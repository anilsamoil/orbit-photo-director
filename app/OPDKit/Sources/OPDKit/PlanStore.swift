import Foundation

/// A cache of one verified plan per account. `commit.json` is the only plan record.
public actor PlanStore {
  private let files: DirectoryFileRoot
  private let clock: any OPDClock
  private var state = Active()
  private var loaded = false
  private var nextAttempt: UInt64 = 0
  private var live: [String: AttemptID] = [:]
  private var snapshots: [String: Snapshot] = [:]
  private var invalidated: Set<String> = []
  private var stagedBytes = 0
  private var afterSeal: (@Sendable (String) -> Void)?

  public init(root: DirectoryFileRoot, clock: any OPDClock) {
    files = root
    self.clock = clock
  }

  public func storageAvailable() -> Bool { files.protectedStorageAvailable() }
  public func now() -> Date { clock.now() }

  func setAfterSeal(_ hook: (@Sendable (String) -> Void)?) { afterSeal = hook }
  func currentAttempt(for account: AccountID) -> AttemptID? { live[account.rawValue] }

  public func activation() throws -> Activation {
    try load()
    return Activation(token: state.token, accountID: state.accountID, profileID: state.profileID)
  }

  @discardableResult
  public func setActiveSession(account: AccountID, profile: ProfileID) throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try load()
    let fence = (try? parsedCommit(account))?.fence ?? [:]
    let nextToken = state.token &+ 1 == 0 ? 1 : state.token &+ 1
    let next = Active(token: nextToken, accountID: account, profileID: profile, fence: fence)
    let previous = state
    state = next
    do {
      try writeAccountSession(account)
      try writeActive()
    } catch {
      state = previous
      throw error
    }
    invalidated.remove(account.rawValue)
    snapshots.removeValue(forKey: account.rawValue)
    if try files.exists(AccountLayout.pause(account)) { try? files.remove(AccountLayout.pause(account)) }
    if try files.exists(AccountLayout.backoff(account)) { try? files.remove(AccountLayout.backoff(account)) }
    return Activation(token: state.token, accountID: account, profileID: profile)
  }

  public func setOwnProfiles(_ revisions: [ProfileID: String]) throws {
    try load()
    guard let account = state.accountID else { throw StoreFailure.io("session") }
    let previous = state
    state.fence = Dictionary(uniqueKeysWithValues: revisions.map { ($0.key.rawValue, $0.value) })
    do { try writeAccountSession(account) }
    catch {
      state = previous
      throw error
    }
    invalidated.remove(account.rawValue)
    snapshots.removeValue(forKey: account.rawValue)
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try load()
    live.removeAll()
    guard let account = state.accountID else {
      state.profileID = nil
      try writeActive()
      return Activation(token: state.token, accountID: nil, profileID: nil)
    }
    let saved = state
    state.accountID = nil
    state.profileID = nil
    do {
      if try files.exists(AccountLayout.accountDirectory(account)) {
        try? files.remove(AccountLayout.trashedAccount(account))
        try files.rename(AccountLayout.accountDirectory(account), to: AccountLayout.trashedAccount(account))
      }
    } catch {
      state = saved
      throw error
    }
    do { try files.remove(AccountLayout.trashedAccount(account)) }
    catch { try noteRetry(AccountLayout.trashDirectory) }
    snapshots.removeValue(forKey: account.rawValue)
    invalidated.remove(account.rawValue)
    state.token = state.token &+ 1 == 0 ? 1 : state.token &+ 1
    try writeActive()
    return Activation(token: state.token, accountID: nil, profileID: nil)
  }

  public func versionFloor(for account: AccountID) throws -> PlanVersion? {
    try parsedCommit(account)?.floor
  }

  public func installedPlan(for account: AccountID) throws -> InstalledPlan? {
    guard let snapshot = try openSnapshot(account) else { return nil }
    var hashes: [String: String] = [:]
    for artifact in snapshot.manifest.artifacts {
      if hashes[artifact.key] != nil { throw StoreFailure.corrupt }
      hashes[artifact.key] = artifact.sha256
    }
    return InstalledPlan(
      version: snapshot.manifest.version,
      generatedAt: snapshot.manifest.generatedAt,
      tleEpoch: snapshot.manifest.tleEpoch,
      artifactSHA256: hashes,
      manifestBytes: snapshot.manifestBytes
    )
  }

  public func retainedVersions(for account: AccountID) throws -> [PlanVersion] {
    guard let plan = try installedPlan(for: account) else { return [] }
    return [plan.version]
  }

  public func profile(account: AccountID, profile: ProfileID) throws -> ProfileAvailability {
    guard let snapshot = try openSnapshot(account) else { return .notInstalled }
    guard snapshot.record.fence[profile.rawValue] != nil else { return .notInstalled }
    guard snapshot.record.profile == profile.rawValue else { return .notInstalled }
    let digest = snapshot.record.profileSHA256
    let path = AccountLayout.profileFile(generationID: snapshot.record.generation, account: account, profile: profile.rawValue)
    guard let data = try readFile(path), SHA256.hex(of: data) == digest else {
      invalidate(account)
      return .notInstalled
    }
    return .document(try ProfileDocumentParser.parse(data, profile: profile))
  }

  public func servingSnapshot() throws -> ServingSnapshot? {
    let current = try activation()
    guard let account = current.accountID, let profileID = current.profileID else { return nil }
    guard let plan = try installedPlan(for: account) else { return nil }
    return ServingSnapshot(
      activation: current.token,
      accountID: account,
      profileID: profileID,
      plan: plan,
      profile: try profile(account: account, profile: profileID)
    )
  }

  public func artifactBytes(account: AccountID, named key: String) throws -> Data {
    guard let snapshot = try openSnapshot(account) else { throw StoreFailure.noPlan }
    guard let artifact = snapshot.manifest.artifacts.first(where: { $0.key == key }) else { throw StoreFailure.missingArtifact }
    let path = "\(AccountLayout.generation(account, snapshot.record.generation))/files/\(artifact.path)"
    guard let data = try readFile(path), data.count == artifact.byteCount, SHA256.hex(of: data) == artifact.sha256 else {
      invalidate(account)
      throw StoreFailure.noPlan
    }
    return data
  }

  public func diagnostic(for account: AccountID) throws -> PlanDiagnostic? {
    guard try files.exists(AccountLayout.diagnostic(account)) else { return nil }
    guard let object = try? jsonObject(AccountLayout.diagnostic(account)),
      let reason = JSON.string(object["reason"] ?? NSNull()),
      let updateNeeded = JSON.boolean(object["updateNeeded"] ?? NSNull()),
      let recorded = JSON.integer(object["recordedAt"] ?? NSNull())
    else { return nil }
    return PlanDiagnostic(
      accountID: account,
      reason: reason,
      updateNeeded: updateNeeded,
      recordedAt: Date(timeIntervalSince1970: TimeInterval(recorded) / 1000)
    )
  }

  func prepareForSync() throws {
    try load()
    try files.retryPendingSyncs()
    try retryRecorded()
    if let account = state.accountID { try removeStaging(account) }
  }

  func boundRevision(account: AccountID, profile: ProfileID) throws -> String? {
    try load()
    guard state.accountID == account, state.profileID == profile else { return nil }
    return state.fence[profile.rawValue]
  }

  func fenceMoved(account: AccountID, profile: ProfileID, from revision: String?) -> Bool {
    state.accountID != account || state.profileID != profile || state.fence[profile.rawValue] != revision
  }

  func admitSync() throws -> Admission {
    guard files.protectedStorageAvailable() else { return .deferred }
    try load()
    guard let account = state.accountID, let profile = state.profileID else { return .noSession }
    if try files.exists(AccountLayout.pause(account)) { return .paused(state.token) }
    if let until = try backoffUntil(account), clock.now() < until { return .backedOff(until, state.token) }
    try prepareForSync()
    nextAttempt += 1
    let attempt = AttemptID(raw: nextAttempt, generation: UUID().uuidString.lowercased())
    live[account.rawValue] = attempt
    stagedBytes = 0
    return .started(attempt, state.token, account, profile)
  }

  func stage(
    _ data: Data,
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID,
    profile: ProfileID,
    path: String,
    maximum: Int,
    revisionAtStart: String?
  ) throws -> CommitEffect? {
    guard admit(account, attempt, activation) else { return .staleActivation }
    if fenceMoved(account: account, profile: profile, from: revisionAtStart) {
      return .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
    }
    guard data.count <= maximum, data.count <= PlanLimits.maxFileBytes else {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    if stagedBytes > PlanLimits.maxFileBytes - data.count {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    stagedBytes += data.count
    let relative = "\(AccountLayout.staging(account, attempt.generation))/files/\(path)"
    try files.write(data, to: relative)
    guard try fileIsRegular(relative) else { return .rejected(PlanRejection.unreadable("unreadable-artifact:\(path)")) }
    return nil
  }

  func stageProfile(
    _ data: Data,
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID,
    profile: ProfileID
  ) throws -> CommitEffect? {
    guard admit(account, attempt, activation) else { return .staleActivation }
    guard data.count <= PlanLimits.maxFileBytes else { return .rejected(PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)) }
    let relative = "\(AccountLayout.staging(account, attempt.generation))/profile/\(AccountLayout.encode(profile.rawValue)).json"
    try files.write(data, to: relative)
    guard try fileIsRegular(relative) else { return .rejected(PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)) }
    return nil
  }

  func publish(
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID,
    profile: ProfileID,
    manifestBytes: Data,
    download: ProfileDownload,
    revisionAtStart: String?
  ) throws -> CommitEffect {
    guard admit(account, attempt, activation) else { return .staleActivation }
    if fenceMoved(account: account, profile: profile, from: revisionAtStart) {
      try? removeStaging(account)
      return .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
    }
    let manifest: PlanManifest
    do { manifest = try PlanManifestParser.parse(manifestBytes) }
    catch let rejection as PlanRejection { return .rejected(rejection) }
    guard manifest.artifacts.count <= PlanLimits.maxArtifacts else {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    if let floor = try versionFloor(for: account), manifest.version < floor {
      return .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
    }
    if case .notFound = download {
      return .rejected(PlanRejection(reason: "ambiguous-profile", updateNeeded: false, backsOff: true))
    }
    guard case .body = download else {
      return .rejected(PlanRejection(reason: "ambiguous-profile", updateNeeded: false, backsOff: true))
    }
    let staging = AccountLayout.staging(account, attempt.generation)
    let profilePath = "\(staging)/profile/\(AccountLayout.encode(profile.rawValue)).json"
    guard let profileData = try readFile(profilePath) else {
      return .rejected(PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true))
    }
    let parsed = try ProfileDocumentParser.parse(profileData, profile: profile)
    let digest = SHA256.hex(of: parsed.bytes)
    for artifact in manifest.artifacts {
      guard let staged = try readFile("\(staging)/files/\(artifact.path)"),
        staged.count == artifact.byteCount,
        SHA256.hex(of: staged) == artifact.sha256
      else {
        return .rejected(PlanRejection(reason: "hash-mismatch:\(artifact.key)", updateNeeded: true, backsOff: true))
      }
    }
    if let snapshot = try openSnapshot(account),
      snapshot.manifestSHA256 == SHA256.hex(of: manifestBytes),
      snapshot.record.profile == profile.rawValue,
      snapshot.record.profileSHA256 == digest,
      snapshot.record.fence[profile.rawValue] == revisionAtStart,
      try installedFilesMatch(snapshot, account: account)
    {
      try? removeStaging(account)
      try? files.remove(AccountLayout.diagnostic(account))
      try? files.remove(AccountLayout.backoff(account))
      finishAttempt(account, attempt)
      try retryRecorded()
      return .unchanged(manifest.version)
    }
    try files.write(manifestBytes, to: "\(staging)/manifest.json")
    var fence = (try? parsedCommit(account))?.fence ?? [:]
    if state.accountID == account { fence = state.fence }
    if fence[profile.rawValue] == nil { fence[profile.rawValue] = revisionAtStart ?? "" }
    let sealObject: [String: Any] = [
      "generation": attempt.generation,
      "manifestSHA256": SHA256.hex(of: manifestBytes),
      "profile": profile.rawValue,
      "profiles": [profile.rawValue: digest],
      "version": manifest.version.rawValue,
    ]
    let sealData = try JSON.data(from: sealObject)
    try files.write(sealData, to: "\(staging)/sealed.json")
    afterSeal?(staging)
    guard try readFile("\(staging)/sealed.json") == sealData else {
      return .rejected(PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true))
    }
    try verifyTree(staging, manifest: manifest, manifestBytes: manifestBytes, profile: profile, profileDigest: digest, sealData: sealData)
    guard admit(account, attempt, activation), !fenceMoved(account: account, profile: profile, from: revisionAtStart) else {
      try? removeStaging(account)
      return fenceMoved(account: account, profile: profile, from: revisionAtStart)
        ? .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
        : .staleActivation
    }
    let destination = AccountLayout.generation(account, attempt.generation)
    try files.rename(staging, to: destination)
    guard try readFile("\(destination)/sealed.json") == sealData else {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    try verifyTree(destination, manifest: manifest, manifestBytes: manifestBytes, profile: profile, profileDigest: digest, sealData: sealData)
    let prior = try parsedCommit(account)
    let floor = prior.map { manifest.version > $0.floor ? manifest.version : $0.floor } ?? manifest.version
    let record = CommitFile(
      seq: (prior?.seq ?? 0) + 1,
      generation: attempt.generation,
      floor: floor,
      profile: profile.rawValue,
      profileSHA256: digest,
      sealSHA256: SHA256.hex(of: sealData),
      version: manifest.version,
      fence: fence
    )
    let commitData = try JSON.data(from: encode(record))
    try files.write(commitData, to: AccountLayout.commitFile(account))
    guard try readFile(AccountLayout.commitFile(account)) == commitData else {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    state.fence = fence
    try writeAccountSession(account)
    snapshots[account.rawValue] = Snapshot(record: record, manifest: manifest, manifestBytes: manifestBytes, manifestSHA256: SHA256.hex(of: manifestBytes))
    invalidated.remove(account.rawValue)
    try? files.remove(AccountLayout.diagnostic(account))
    try? files.remove(AccountLayout.backoff(account))
    try? files.remove(AccountLayout.pause(account))
    finishAttempt(account, attempt)
    try retryRecorded()
    return .installed(manifest.version)
  }

  func failAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID, _ rejection: PlanRejection) throws -> AttemptWrite {
    guard admit(account, attempt, activation) else { return .superseded }
    try writeDiagnostic(rejection, account)
    if rejection.backsOff { try writeBackoff(account) }
    finishAttempt(account, attempt)
    return .applied
  }

  func pauseAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID) throws -> AttemptWrite {
    guard admit(account, attempt, activation) else { return .superseded }
    try writeJSON(["reason": "unauthorized"], AccountLayout.pause(account))
    try writeDiagnostic(PlanRejection(reason: "unauthorized", updateNeeded: false, backsOff: false), account)
    finishAttempt(account, attempt)
    return .applied
  }

  func discardStaging(account: AccountID, attempt: AttemptID) {
    try? files.remove(AccountLayout.staging(account, attempt.generation))
  }

  private func verifyTree(
    _ directory: String,
    manifest: PlanManifest,
    manifestBytes: Data,
    profile: ProfileID,
    profileDigest: String,
    sealData: Data
  ) throws {
    guard try readFile("\(directory)/manifest.json") == manifestBytes else {
      throw PlanRejection.unreadable("unreadable-manifest")
    }
    for artifact in manifest.artifacts {
      guard let data = try readFile("\(directory)/files/\(artifact.path)"),
        data.count == artifact.byteCount,
        SHA256.hex(of: data) == artifact.sha256
      else { throw PlanRejection(reason: "hash-mismatch:\(artifact.key)", updateNeeded: true, backsOff: true) }
      try PlanManifestParser.validate(key: artifact.key, data: data)
    }
    guard let profileData = try readFile("\(directory)/profile/\(AccountLayout.encode(profile.rawValue)).json"),
      SHA256.hex(of: profileData) == profileDigest
    else { throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true) }
    guard try readFile("\(directory)/sealed.json") == sealData, parseSeal(sealData)?.profiles[profile.rawValue] == profileDigest else {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
  }

  private func openSnapshot(_ account: AccountID) throws -> Snapshot? {
    if invalidated.contains(account.rawValue) { return nil }
    if let existing = snapshots[account.rawValue],
      let current = try parsedCommit(account),
      current.generation == existing.record.generation,
      current.sealSHA256 == existing.record.sealSHA256,
      let manifestBytes = try readFile("\(AccountLayout.generation(account, existing.record.generation))/manifest.json"),
      SHA256.hex(of: manifestBytes) == existing.manifestSHA256
    {
      return existing
    }
    snapshots.removeValue(forKey: account.rawValue)
    guard let record = try parsedCommit(account) else { return nil }
    if state.accountID == account, state.fence != record.fence { return nil }
    let directory = AccountLayout.generation(account, record.generation)
    guard let sealBytes = try readFile("\(directory)/sealed.json"),
      SHA256.hex(of: sealBytes) == record.sealSHA256,
      let seal = parseSeal(sealBytes),
      seal.generation == record.generation,
      seal.profile == record.profile,
      seal.profiles[record.profile] == record.profileSHA256,
      let manifestBytes = try readFile("\(directory)/manifest.json"),
      SHA256.hex(of: manifestBytes) == seal.manifestSHA256,
      let manifest = try? PlanManifestParser.parse(manifestBytes),
      manifest.version == seal.version,
      let profileData = try readFile(AccountLayout.profileFile(generationID: record.generation, account: account, profile: record.profile)),
      SHA256.hex(of: profileData) == record.profileSHA256
    else { return nil }
    let snapshot = Snapshot(record: record, manifest: manifest, manifestBytes: manifestBytes, manifestSHA256: seal.manifestSHA256)
    snapshots[account.rawValue] = snapshot
    return snapshot
  }

  private func installedFilesMatch(_ snapshot: Snapshot, account: AccountID) throws -> Bool {
    let directory = AccountLayout.generation(account, snapshot.record.generation)
    for artifact in snapshot.manifest.artifacts {
      guard let data = try readFile("\(directory)/files/\(artifact.path)"),
        data.count == artifact.byteCount,
        SHA256.hex(of: data) == artifact.sha256
      else { return false }
    }
    return true
  }

  private func invalidate(_ account: AccountID) {
    invalidated.insert(account.rawValue)
    snapshots.removeValue(forKey: account.rawValue)
  }

  private func parsedCommit(_ account: AccountID) throws -> CommitFile? {
    let path = AccountLayout.commitFile(account)
    do {
      guard try files.exists(path) else { return nil }
      let data = try files.read(path, maximumBytes: PlanLimits.maxFileBytes)
      guard let object = try? JSON.object(JSON.value(from: data)), let record = parseCommit(object) else { return nil }
      return record
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "access" { throw error }
      return nil
    }
  }

  private func parseCommit(_ object: [String: Any]) -> CommitFile? {
    guard let seq = JSON.integer(object["seq"] ?? NSNull()),
      let generation = JSON.string(object["generation"] ?? NSNull()),
      AccountLayout.safeGeneration(generation),
      let floorText = JSON.string(object["floor"] ?? NSNull()),
      let floor = PlanVersion(floorText),
      let profile = JSON.string(object["profile"] ?? NSNull()),
      let profileSHA = JSON.string(object["profileSHA256"] ?? NSNull()),
      let sealSHA = JSON.string(object["sealSHA256"] ?? NSNull()),
      let versionText = JSON.string(object["version"] ?? NSNull()),
      let version = PlanVersion(versionText),
      let fence = stringMap(object["fence"] ?? NSNull())
    else { return nil }
    return CommitFile(
      seq: UInt64(seq),
      generation: generation,
      floor: floor,
      profile: profile,
      profileSHA256: profileSHA,
      sealSHA256: sealSHA,
      version: version,
      fence: fence
    )
  }

  private func encode(_ record: CommitFile) -> [String: Any] {
    [
      "fence": record.fence,
      "floor": record.floor.rawValue,
      "generation": record.generation,
      "profile": record.profile,
      "profileSHA256": record.profileSHA256,
      "sealSHA256": record.sealSHA256,
      "seq": Int(record.seq),
      "version": record.version.rawValue,
    ]
  }

  private func parseSeal(_ data: Data) -> SealFile? {
    guard let object = try? JSON.object(JSON.value(from: data)),
      let generation = JSON.string(object["generation"] ?? NSNull()),
      let digest = JSON.string(object["manifestSHA256"] ?? NSNull()),
      let versionText = JSON.string(object["version"] ?? NSNull()),
      let version = PlanVersion(versionText),
      let profile = JSON.string(object["profile"] ?? NSNull()),
      let profiles = JSON.object(object["profiles"] ?? NSNull())
    else { return nil }
    var digests: [String: String] = [:]
    for (id, value) in profiles {
      guard let sha = JSON.string(value) else { return nil }
      digests[id] = sha
    }
    guard digests[profile] != nil else { return nil }
    return SealFile(generation: generation, manifestSHA256: digest, version: version, profile: profile, profiles: digests)
  }

  private func load() throws {
    if loaded { return }
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try? emptyTrash()
    try retryRecorded()
    if try files.exists(AccountLayout.session) {
      let object = try jsonObject(AccountLayout.session)
      guard let token = JSON.integer(object["token"] ?? NSNull()), token > 0 else { throw StoreFailure.corrupt }
      let account = JSON.string(object["account"] ?? NSNull()).flatMap(AccountID.init)
      let profile = JSON.string(object["profile"] ?? NSNull()).flatMap(ProfileID.init)
      guard (account == nil) == (profile == nil) else { throw StoreFailure.corrupt }
      let fence = account.flatMap { try? parsedCommit($0)?.fence } ?? [:]
      state = Active(token: UInt64(token), accountID: account, profileID: profile, fence: fence)
    }
    loaded = true
  }

  private func writeActive() throws {
    var object: [String: Any] = ["token": Int(state.token)]
    if let account = state.accountID, let profile = state.profileID {
      object["account"] = account.rawValue
      object["profile"] = profile.rawValue
    } else {
      object["account"] = NSNull()
      object["profile"] = NSNull()
    }
    try writeJSON(object, AccountLayout.session)
  }

  private func writeAccountSession(_ account: AccountID) throws {
    guard state.accountID == account, let profile = state.profileID else { return }
    try writeJSON(
      ["fence": state.fence, "profile": profile.rawValue, "token": Int(state.token)],
      AccountLayout.sessionFile(account)
    )
  }

  private func emptyTrash() throws {
    if try files.exists(AccountLayout.trashDirectory) {
      try files.remove(AccountLayout.trashDirectory)
    }
  }

  private func removeStaging(_ account: AccountID) throws {
    if try files.exists(AccountLayout.stagingRoot(account)) {
      try files.remove(AccountLayout.stagingRoot(account))
    }
  }

  private func noteRetry(_ path: String) throws {
    var lines = (try? files.read(AccountLayout.retryFile, maximumBytes: 4096)).map { String(decoding: $0, as: UTF8.self).split(separator: "\n").map(String.init) } ?? []
    if !lines.contains(path) { lines.append(path) }
    try writeJSON(["paths": lines], AccountLayout.retryFile)
  }

  private func retryRecorded() throws {
    guard try files.exists(AccountLayout.retryFile) else { return }
    guard let object = try? jsonObject(AccountLayout.retryFile), let paths = JSON.array(object["paths"] ?? NSNull()) else { return }
    var left: [String] = []
    for value in paths {
      guard let path = JSON.string(value), path == AccountLayout.trashDirectory || path.hasSuffix("/staging") else { continue }
      do {
        if try files.exists(path) { try files.remove(path) }
      } catch {
        left.append(path)
      }
    }
    if left.isEmpty {
      try? files.remove(AccountLayout.retryFile)
    } else {
      try writeJSON(["paths": left], AccountLayout.retryFile)
    }
  }

  private func fileIsRegular(_ relative: String) throws -> Bool {
    do {
      _ = try files.read(relative, maximumBytes: 1)
      return true
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "not-regular" { return false }
      if case .io(let reason) = error, reason == "size" { return true }
      throw error
    }
  }

  private func admit(_ account: AccountID, _ attempt: AttemptID, _ activation: UInt64) -> Bool {
    state.token == activation && state.accountID == account && live[account.rawValue]?.raw == attempt.raw
  }

  private func finishAttempt(_ account: AccountID, _ attempt: AttemptID) {
    if live[account.rawValue]?.raw == attempt.raw { live[account.rawValue] = nil }
  }

  private func backoffUntil(_ account: AccountID) throws -> Date? {
    guard try files.exists(AccountLayout.backoff(account)) else { return nil }
    guard let object = try? jsonObject(AccountLayout.backoff(account)),
      let millis = JSON.integer(object["nextAttemptAt"] ?? NSNull())
    else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(millis) / 1000)
  }

  private func writeBackoff(_ account: AccountID) throws {
    let count = ((try? jsonObject(AccountLayout.backoff(account))).flatMap { JSON.integer($0["failureCount"] ?? NSNull()) } ?? 0) + 1
    let delay = min(900, 30 * (1 << min(count - 1, 5)))
    let until = clock.now().addingTimeInterval(TimeInterval(delay))
    try writeJSON(["failureCount": count, "nextAttemptAt": Int(until.timeIntervalSince1970 * 1000)], AccountLayout.backoff(account))
  }

  private func writeDiagnostic(_ rejection: PlanRejection, _ account: AccountID) throws {
    let millis = Int(clock.now().timeIntervalSince1970 * 1000)
    try writeJSON(["reason": rejection.reason, "updateNeeded": rejection.updateNeeded, "recordedAt": millis], AccountLayout.diagnostic(account))
  }

  private func jsonObject(_ relative: String) throws -> [String: Any] {
    let data = try files.read(relative, maximumBytes: PlanLimits.maxFileBytes)
    guard let object = try JSON.object(JSON.value(from: data)) else { throw StoreFailure.corrupt }
    return object
  }

  private func readFile(_ relative: String) throws -> Data? {
    do { return try files.read(relative, maximumBytes: PlanLimits.maxFileBytes) }
    catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "access" { throw error }
      return nil
    }
  }

  private func writeJSON(_ object: Any, _ relative: String) throws {
    try files.write(try JSON.data(from: object), to: relative)
  }

  private func stringMap(_ value: Any) -> [String: String]? {
    guard let object = JSON.object(value) else { return nil }
    var map: [String: String] = [:]
    for (key, item) in object {
      guard let text = JSON.string(item) else { return nil }
      map[key] = text
    }
    return map
  }
}

private struct Active {
  var token: UInt64 = 0
  var accountID: AccountID?
  var profileID: ProfileID?
  var fence: [String: String] = [:]
}

private struct CommitFile {
  var seq: UInt64
  var generation: String
  var floor: PlanVersion
  var profile: String
  var profileSHA256: String
  var sealSHA256: String
  var version: PlanVersion
  var fence: [String: String]
}

private struct SealFile {
  var generation: String
  var manifestSHA256: String
  var version: PlanVersion
  var profile: String
  var profiles: [String: String]
}

private struct Snapshot {
  var record: CommitFile
  var manifest: PlanManifest
  var manifestBytes: Data
  var manifestSHA256: String
}
