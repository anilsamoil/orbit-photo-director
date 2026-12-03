import Foundation

/// A cache of one account's server plan. `commit.json` names the live generation.
public actor PlanStore {
  private let files: DirectoryFileRoot
  private let clock: any OPDClock
  private var state = SessionState()
  private var sessionLoaded = false
  private var nextAttempt: UInt64 = 0
  private var live: [String: AttemptID] = [:]
  private var untrusted: Set<String> = []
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
    try loadSession()
    return visibleActivation()
  }

  @discardableResult
  public func setActiveSession(account: AccountID, profile: ProfileID) throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try loadSession()
    guard !state.pendingSignOut else { throw StoreFailure.io("sign-out") }
    var next = state
    next.generation += 1
    next.token = next.token &+ 1
    if next.token == 0 { next.token = 1 }
    next.accountID = account
    next.profileID = profile
    next.pendingSignOut = false
    if next.ownProfiles[profile.rawValue] == nil { next.ownProfiles[profile.rawValue] = "1" }
    let previous = state
    state = next
    do { try writeSession() }
    catch {
      state = previous
      throw error
    }
    sessionLoaded = true
    if try files.exists(AccountLayout.pause(account)) { try? files.remove(AccountLayout.pause(account)) }
    if try files.exists(AccountLayout.backoff(account)) { try? files.remove(AccountLayout.backoff(account)) }
    return visibleActivation()
  }

  public func setOwnProfiles(_ revisions: [ProfileID: String]) throws {
    try loadSession()
    guard !state.pendingSignOut, state.accountID != nil else { throw StoreFailure.io("sign-out") }
    let previous = state
    state.ownProfiles = Dictionary(uniqueKeysWithValues: revisions.map { ($0.key.rawValue, $0.value) })
    do {
      try writeSession()
      if let account = state.accountID { try writeFence(account) }
    } catch {
      state = previous
      throw error
    }
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try loadSession()
    live.removeAll()
    let generation = state.generation == 0 ? 1 : state.generation
    state.generation = generation
    state.token = nextToken()
    state.accountID = nil
    state.profileID = nil
    state.pendingSignOut = true
    try writeSession()
    try writeJSON(["generation": Int(generation)], AccountLayout.sessionSignout)
    state.pendingSignOut = false
    try writeSession()
    try? files.remove(AccountLayout.sessionSignout)
    sessionLoaded = true
    return visibleActivation()
  }

  public func versionFloor(for account: AccountID) throws -> PlanVersion? {
    switch try readCommit(account) {
    case .absent:
      return nil
    case .record(let record):
      return record.floor
    case .damaged:
      return try loadHistory(account)?.floor
    }
  }

  public func installedPlan(for account: AccountID) throws -> InstalledPlan? {
    try retryCleanup(account)
    guard let live = try liveUnit(account) else { return nil }
    var hashes: [String: String] = [:]
    for artifact in live.manifest.artifacts {
      if hashes[artifact.key] != nil { throw StoreFailure.corrupt }
      hashes[artifact.key] = artifact.sha256
    }
    return InstalledPlan(
      version: live.manifest.version,
      generatedAt: live.manifest.generatedAt,
      tleEpoch: live.manifest.tleEpoch,
      artifactSHA256: hashes,
      manifestBytes: live.manifestBytes
    )
  }

  public func retainedVersions(for account: AccountID) throws -> [PlanVersion] {
    guard case .record(let record) = try readCommit(account) else { return [] }
    var versions: [PlanVersion] = []
    if let live = try liveUnit(account) { versions.append(live.manifest.version) }
    if let previous = record.previous?.version, !versions.contains(previous) { versions.append(previous) }
    return versions
  }

  public func profile(account: AccountID, profile: ProfileID) throws -> ProfileAvailability {
    try retryCleanup(account)
    guard let live = try liveUnit(account) else { return .notInstalled }
    let allowed = try fence(account)
    guard let revision = allowed[profile.rawValue] else {
      guard live.seal.profiles[profile.rawValue] != nil else { return .notInstalled }
      try noteCleanup(account, AccountLayout.profileFile(generationID: live.record.generation, account: account, profile: profile.rawValue))
      return .removed
    }
    guard live.record.profileRevisions[profile.rawValue] == revision else {
      try noteCleanup(account, AccountLayout.profileFile(generationID: live.record.generation, account: account, profile: profile.rawValue))
      return .removed
    }
    guard let digest = live.seal.profiles[profile.rawValue] else { return .notInstalled }
    let path = AccountLayout.profileFile(generationID: live.record.generation, account: account, profile: profile.rawValue)
    guard let data = try readCapped(path), SHA256.hex(of: data) == digest else {
      untrusted.insert(live.record.generation)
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
    guard let live = try liveUnit(account) else { throw StoreFailure.noPlan }
    if let data = try artifactData(live, account: account, key: key) { return data }
    untrusted.insert(live.record.generation)
    guard let earlier = try previousUnit(live.record, account: account),
      let data = try artifactData(earlier, account: account, key: key)
    else { throw StoreFailure.noPlan }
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
    try loadSession()
    guard let account = state.accountID, !state.pendingSignOut else { return }
    try retryCleanup(account)
    try writeFence(account)
  }

  func admitSync() throws -> Admission {
    guard files.protectedStorageAvailable() else { return .deferred }
    try loadSession()
    guard !state.pendingSignOut, let account = state.accountID, let profile = state.profileID else { return .noSession }
    if try files.exists(AccountLayout.pause(account)) { return .paused(state.token) }
    if let until = try backoffUntil(account), clock.now() < until { return .backedOff(until, state.token) }
    try retryCleanup(account)
    nextAttempt += 1
    let attempt = AttemptID(raw: nextAttempt, generation: UUID().uuidString.lowercased())
    live[account.rawValue] = attempt
    return .started(attempt, state.token, account, profile)
  }

  func publish(
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID,
    profile: ProfileID,
    manifestBytes: Data,
    artifacts: [String: Data],
    download: ProfileDownload
  ) throws -> CommitEffect {
    let generation = attempt.generation
    let staging = AccountLayout.staging(account, generation)
    guard admit(account, attempt, activation) else {
      try? files.remove(staging)
      return .staleActivation
    }
    guard AccountLayout.safeGeneration(generation) else { throw StoreFailure.io("generation") }
    let manifest: PlanManifest
    do { manifest = try PlanManifestParser.parse(manifestBytes) }
    catch let rejection as PlanRejection { return .rejected(rejection) }
    guard manifest.artifacts.count <= PlanLimits.maxArtifacts,
      manifest.artifacts.allSatisfy({ $0.byteCount <= PlanLimits.maxFileBytes && $0.byteCount >= 0 })
    else { return .rejected(PlanRejection.unreadable("unreadable-manifest")) }
    let prior = try readCommit(account)
    let knownFloor = try floor(of: prior, account: account)
    if let knownFloor, manifest.version < knownFloor {
      return .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
    }
    for artifact in manifest.artifacts {
      guard let bytes = artifacts[artifact.path] else { throw PlanRejection.missing("artifacts.\(artifact.key)") }
      guard bytes.count == artifact.byteCount, bytes.count <= PlanLimits.maxFileBytes, SHA256.hex(of: bytes) == artifact.sha256 else {
        let reason = bytes.count == artifact.byteCount ? "hash-mismatch:\(artifact.key)" : "size-mismatch:\(artifact.key)"
        throw PlanRejection(reason: reason, updateNeeded: true, backsOff: true)
      }
      try PlanManifestParser.validate(key: artifact.key, data: bytes)
    }
    if case .notFound = download {
      return .rejected(PlanRejection(reason: "ambiguous-profile", updateNeeded: false, backsOff: true))
    }
    guard case .body(let body) = download else {
      return .rejected(PlanRejection(reason: "ambiguous-profile", updateNeeded: false, backsOff: true))
    }
    let parsed = try ProfileDocumentParser.parse(body, profile: profile)
    let digest = SHA256.hex(of: parsed.bytes)
    let revision = state.ownProfiles[profile.rawValue] ?? "1"
    if let source = try liveUnit(account),
      !untrusted.contains(source.record.generation),
      source.manifestSHA256 == SHA256.hex(of: manifestBytes),
      source.seal.profiles[profile.rawValue] == digest,
      source.record.profile == profile.rawValue,
      source.record.profileRevisions[profile.rawValue] == revision,
      try filesMatch(source, account: account)
    {
      try retryCleanup(account)
      try? files.remove(staging)
      try? files.remove(AccountLayout.diagnostic(account))
      try? files.remove(AccountLayout.backoff(account))
      finishAttempt(account, attempt)
      return .unchanged(manifest.version)
    }
    if let source = try liveUnit(account), !(try filesMatch(source, account: account)) {
      untrusted.insert(source.record.generation)
    }
    var profiles: [String: String] = [:]
    var revisions: [String: String] = [:]
    if let source = try copySource(account) {
      for (id, sha) in source.seal.profiles where id != profile.rawValue {
        profiles[id] = sha
        revisions[id] = source.record.profileRevisions[id] ?? "1"
      }
    }
    profiles[profile.rawValue] = digest
    revisions[profile.rawValue] = revision
    for artifact in manifest.artifacts {
      try files.write(artifacts[artifact.path] ?? Data(), to: "\(staging)/files/\(artifact.path)")
    }
    try files.write(parsed.bytes, to: "\(staging)/profile/\(AccountLayout.encode(profile.rawValue)).json")
    if let source = try copySource(account) {
      for (id, expected) in profiles where id != profile.rawValue {
        let data = try files.read(
          AccountLayout.profileFile(generationID: source.record.generation, account: account, profile: id),
          maximumBytes: PlanLimits.maxFileBytes
        )
        guard SHA256.hex(of: data) == expected else {
          throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
        }
        try files.write(data, to: "\(staging)/profile/\(AccountLayout.encode(id)).json")
      }
    }
    try files.write(manifestBytes, to: "\(staging)/manifest.json")
    guard admit(account, attempt, activation) else {
      try? files.remove(staging)
      return .staleActivation
    }
    let sealObject: [String: Any] = [
      "generation": generation,
      "manifestSHA256": SHA256.hex(of: manifestBytes),
      "profile": profile.rawValue,
      "profiles": profiles,
      "version": manifest.version.rawValue,
    ]
    let sealData = try JSON.data(from: sealObject)
    try files.write(sealData, to: "\(staging)/sealed.json")
    afterSeal?(staging)
    guard try readCapped("\(staging)/sealed.json") == sealData else {
      return .rejected(PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true))
    }
    try verifyStaged(staging, manifest: manifest, manifestBytes: manifestBytes, profiles: profiles, selected: profile.rawValue, sealData: sealData)
    let destination = AccountLayout.generation(account, generation)
    try files.rename(staging, to: destination)
    guard admit(account, attempt, activation) else { return .staleActivation }
    guard try readCapped("\(destination)/sealed.json") == sealData else {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    let carried = try carriedPrevious(prior, account: account)
    let floor = knownFloor.map { manifest.version > $0 ? manifest.version : $0 } ?? manifest.version
    let record = CommitFile(
      seq: (carried?.seq ?? priorSeq(prior)) + 1,
      generation: generation,
      floor: floor,
      profile: profile.rawValue,
      profileSHA256: digest,
      sealSHA256: SHA256.hex(of: sealData),
      version: manifest.version,
      ownProfiles: state.ownProfiles,
      profileRevisions: revisions,
      previous: carried.map(snapshot)
    )
    let commitData = try JSON.data(from: encode(record))
    try files.write(commitData, to: AccountLayout.commitFile(account))
    guard try readCapped(AccountLayout.commitFile(account)) == commitData else {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    guard try verifyUnit(record, account: account) != nil else {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    let installed = LiveCommit(
      record: record,
      seal: parseSeal(sealData) ?? SealFile(generation: generation, manifestSHA256: "", version: manifest.version, profile: profile.rawValue, profiles: profiles),
      manifest: manifest,
      manifestBytes: manifestBytes,
      manifestSHA256: SHA256.hex(of: manifestBytes)
    )
    guard try filesMatch(installed, account: account) else {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    try? files.remove(AccountLayout.diagnostic(account))
    try? files.remove(AccountLayout.backoff(account))
    try? files.remove(AccountLayout.pause(account))
    finishAttempt(account, attempt)
    try collect(account, keeping: record)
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

  private func verifyStaged(
    _ directory: String,
    manifest: PlanManifest,
    manifestBytes: Data,
    profiles: [String: String],
    selected: String,
    sealData: Data
  ) throws {
    guard try readCapped("\(directory)/manifest.json") == manifestBytes else {
      throw PlanRejection.unreadable("unreadable-manifest")
    }
    guard profiles[selected] != nil else {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
    for artifact in manifest.artifacts {
      guard let data = try readCapped("\(directory)/files/\(artifact.path)"),
        data.count == artifact.byteCount,
        SHA256.hex(of: data) == artifact.sha256
      else { throw PlanRejection(reason: "hash-mismatch:\(artifact.key)", updateNeeded: true, backsOff: true) }
      try PlanManifestParser.validate(key: artifact.key, data: data)
    }
    for (id, sha) in profiles {
      guard let profile = ProfileID(id) else { throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true) }
      guard let data = try readCapped("\(directory)/profile/\(AccountLayout.encode(id)).json"), SHA256.hex(of: data) == sha else {
        throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
      }
      _ = try ProfileDocumentParser.parse(data, profile: profile)
    }
    guard try readCapped("\(directory)/sealed.json") == sealData,
      let document = parseSeal(sealData),
      document.profiles[selected] == profiles[selected]
    else { throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true) }
  }

  private func liveUnit(_ account: AccountID) throws -> LiveCommit? {
    switch try readCommit(account) {
    case .absent:
      return nil
    case .damaged:
      guard let history = try loadHistory(account) else { return nil }
      return try verifyUnit(history, account: account)
    case .record(let record):
      if !untrusted.contains(record.generation), let current = try verifyUnit(record, account: account) {
        return current
      }
      untrusted.insert(record.generation)
      return try previousUnit(record, account: account)
    }
  }

  private func previousUnit(_ record: CommitFile, account: AccountID) throws -> LiveCommit? {
    guard let previous = record.previous else { return nil }
    return try verifyUnit(commit(from: previous, seq: record.seq), account: account)
  }

  private func verifyUnit(_ record: CommitFile, account: AccountID) throws -> LiveCommit? {
    let directory = AccountLayout.generation(account, record.generation)
    guard let sealBytes = try readCapped("\(directory)/sealed.json"),
      SHA256.hex(of: sealBytes) == record.sealSHA256,
      let seal = parseSeal(sealBytes),
      seal.generation == record.generation,
      seal.profile == record.profile,
      seal.profiles[record.profile] == record.profileSHA256,
      let manifestBytes = try readCapped("\(directory)/manifest.json"),
      SHA256.hex(of: manifestBytes) == seal.manifestSHA256,
      let manifest = try? PlanManifestParser.parse(manifestBytes),
      manifest.version == seal.version
    else { return nil }
    if record.ownProfiles[record.profile] == record.profileRevisions[record.profile] {
      guard let profileData = try readCapped(AccountLayout.profileFile(generationID: record.generation, account: account, profile: record.profile)),
        SHA256.hex(of: profileData) == record.profileSHA256
      else { return nil }
    }
    return LiveCommit(record: record, seal: seal, manifest: manifest, manifestBytes: manifestBytes, manifestSHA256: seal.manifestSHA256)
  }

  private func filesMatch(_ live: LiveCommit, account: AccountID) throws -> Bool {
    let directory = AccountLayout.generation(account, live.record.generation)
    for artifact in live.manifest.artifacts {
      guard let data = try readCapped("\(directory)/files/\(artifact.path)"),
        data.count == artifact.byteCount,
        SHA256.hex(of: data) == artifact.sha256
      else { return false }
    }
    return true
  }

  private func copySource(_ account: AccountID) throws -> LiveCommit? {
    guard let source = try liveUnit(account), try filesMatch(source, account: account) else { return nil }
    return source
  }

  private func artifactData(_ live: LiveCommit, account: AccountID, key: String) throws -> Data? {
    guard let artifact = live.manifest.artifacts.first(where: { $0.key == key }) else { throw StoreFailure.missingArtifact }
    guard artifact.byteCount <= PlanLimits.maxFileBytes else { return nil }
    let path = "\(AccountLayout.generation(account, live.record.generation))/files/\(artifact.path)"
    guard let data = try readCapped(path), data.count == artifact.byteCount, SHA256.hex(of: data) == artifact.sha256 else {
      return nil
    }
    return data
  }

  private func collect(_ account: AccountID, keeping record: CommitFile) throws {
    var keep: Set<String> = [record.generation]
    if let previous = record.previous?.generation { keep.insert(previous) }
    if let history = try loadHistory(account) { keep.insert(history.generation) }
    let root = AccountLayout.generations(account)
    for name in try files.children(root) where !keep.contains(name) {
      let path = AccountLayout.generation(account, name)
      do { try files.remove(path) }
      catch is InstallInterruption { throw InstallInterruption() }
      catch { try noteCleanup(account, path) }
    }
    if try files.exists(AccountLayout.stagingRoot(account)) {
      do { try files.remove(AccountLayout.stagingRoot(account)) }
      catch is InstallInterruption { throw InstallInterruption() }
      catch { try noteCleanup(account, AccountLayout.stagingRoot(account)) }
    }
  }

  private func carriedPrevious(_ prior: CommitState, account: AccountID) throws -> CommitFile? {
    switch prior {
    case .record(let old):
      guard let verified = try verifyUnit(old, account: account) else { return try loadHistory(account) }
      var saved = old
      saved.previous = nil
      if try filesMatch(verified, account: account) {
        try writeJSON(encode(saved), AccountLayout.historyFile(account))
      }
      return saved
    case .damaged:
      return try loadHistory(account)
    case .absent:
      return nil
    }
  }

  private func floor(of prior: CommitState, account: AccountID) throws -> PlanVersion? {
    switch prior {
    case .absent:
      return nil
    case .record(let record):
      return record.floor
    case .damaged:
      return try loadHistory(account)?.floor
    }
  }

  private func priorSeq(_ prior: CommitState) -> UInt64 {
    if case .record(let record) = prior { return record.seq }
    return 0
  }

  private func readCommit(_ account: AccountID) throws -> CommitState {
    let path = AccountLayout.commitFile(account)
    let data: Data
    do {
      guard try files.exists(path) else { return .absent }
      data = try files.read(path, maximumBytes: PlanLimits.maxFileBytes)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "access" || reason == "size" { throw error }
      if case .io(let reason) = error, reason.hasPrefix("missing") || reason == "missing root" || reason == "path" {
        return .absent
      }
      throw error
    }
    guard let object = try? JSON.object(JSON.value(from: data)), let record = parseCommit(object) else { return .damaged }
    return .record(record)
  }

  private func loadHistory(_ account: AccountID) throws -> CommitFile? {
    let path = AccountLayout.historyFile(account)
    do {
      guard try files.exists(path) else { return nil }
      let data = try files.read(path, maximumBytes: PlanLimits.maxFileBytes)
      guard let object = try? JSON.object(JSON.value(from: data)) else { return nil }
      return parseCommit(object)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "access" { throw error }
      return nil
    }
  }

  private func fence(_ account: AccountID) throws -> [String: String] {
    switch try readCommit(account) {
    case .record(let record):
      return record.ownProfiles
    case .damaged:
      return try loadHistory(account)?.ownProfiles ?? [:]
    case .absent:
      return [:]
    }
  }

  private func writeFence(_ account: AccountID) throws {
    guard case .record(var record) = try readCommit(account) else { return }
    guard record.ownProfiles != state.ownProfiles else { return }
    record.ownProfiles = state.ownProfiles
    try writeJSON(encode(record), AccountLayout.commitFile(account))
  }

  private func cleanupPaths(_ account: AccountID) throws -> [String] {
    let path = AccountLayout.cleanupFile(account)
    guard try files.exists(path) else { return [] }
    guard let object = try? jsonObject(path), let paths = JSON.array(object["paths"] ?? NSNull()) else { return [] }
    return paths.compactMap { JSON.string($0) }
  }

  private func noteCleanup(_ account: AccountID, _ path: String) throws {
    var paths = try cleanupPaths(account)
    if !paths.contains(path) { paths.append(path) }
    try writeJSON(["paths": paths], AccountLayout.cleanupFile(account))
  }

  private func retryCleanup(_ account: AccountID) throws {
    let paths = try cleanupPaths(account)
    guard !paths.isEmpty else { return }
    var left: [String] = []
    for path in paths {
      do { try files.remove(path) } catch { left.append(path) }
    }
    if left.isEmpty {
      try? files.remove(AccountLayout.cleanupFile(account))
    } else {
      try writeJSON(["paths": left], AccountLayout.cleanupFile(account))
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
      let version = PlanVersion(versionText)
    else { return nil }
    let ownProfiles = stringMap(object["ownProfiles"] ?? NSNull()) ?? [:]
    let profileRevisions = stringMap(object["profileRevisions"] ?? NSNull()) ?? [:]
    var previous: PreviousCommit?
    if let nested = JSON.object(object["previous"] ?? NSNull()) {
      guard let parsed = parseCommit(nested) else { return nil }
      previous = snapshot(parsed)
    }
    return CommitFile(
      seq: UInt64(seq),
      generation: generation,
      floor: floor,
      profile: profile,
      profileSHA256: profileSHA,
      sealSHA256: sealSHA,
      version: version,
      ownProfiles: ownProfiles,
      profileRevisions: profileRevisions,
      previous: previous
    )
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

  private func encode(_ record: CommitFile) -> [String: Any] {
    var object: [String: Any] = [
      "floor": record.floor.rawValue,
      "generation": record.generation,
      "ownProfiles": record.ownProfiles,
      "profile": record.profile,
      "profileRevisions": record.profileRevisions,
      "profileSHA256": record.profileSHA256,
      "sealSHA256": record.sealSHA256,
      "seq": Int(record.seq),
      "version": record.version.rawValue,
    ]
    if let previous = record.previous {
      object["previous"] = encode(commit(from: previous, seq: 0))
    }
    return object
  }

  private func snapshot(_ record: CommitFile) -> PreviousCommit {
    PreviousCommit(
      generation: record.generation,
      floor: record.floor,
      profile: record.profile,
      profileSHA256: record.profileSHA256,
      sealSHA256: record.sealSHA256,
      version: record.version,
      ownProfiles: record.ownProfiles,
      profileRevisions: record.profileRevisions
    )
  }

  private func commit(from previous: PreviousCommit, seq: UInt64) -> CommitFile {
    CommitFile(
      seq: seq,
      generation: previous.generation,
      floor: previous.floor,
      profile: previous.profile,
      profileSHA256: previous.profileSHA256,
      sealSHA256: previous.sealSHA256,
      version: previous.version,
      ownProfiles: previous.ownProfiles,
      profileRevisions: previous.profileRevisions,
      previous: nil
    )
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

  private func loadSession() throws {
    if sessionLoaded { return }
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    if try files.exists(AccountLayout.session) {
      try applySession(try jsonObject(AccountLayout.session))
    }
    if try files.exists(AccountLayout.sessionSignout) {
      let marker = try jsonObject(AccountLayout.sessionSignout)
      let markerGeneration = JSON.integer(marker["generation"] ?? NSNull())
      if markerGeneration == Int(state.generation) {
        state.accountID = nil
        state.profileID = nil
        state.pendingSignOut = false
        try? writeSession()
        try? files.remove(AccountLayout.sessionSignout)
      }
    }
    if state.pendingSignOut {
      state.accountID = nil
      state.profileID = nil
    }
    sessionLoaded = true
  }

  private func applySession(_ object: [String: Any]) throws {
    guard let token = JSON.integer(object["token"] ?? NSNull()), token > 0 else { throw StoreFailure.corrupt }
    guard let generation = JSON.integer(object["generation"] ?? NSNull()), generation >= 0 else { throw StoreFailure.corrupt }
    let account = JSON.string(object["account"] ?? NSNull()).flatMap(AccountID.init)
    let profile = JSON.string(object["profile"] ?? NSNull()).flatMap(ProfileID.init)
    guard (account == nil) == (profile == nil) else { throw StoreFailure.corrupt }
    state.token = UInt64(token)
    state.generation = UInt64(generation)
    state.accountID = account
    state.profileID = profile
    state.pendingSignOut = JSON.boolean(object["pendingSignOut"] ?? NSNull()) ?? false
    state.ownProfiles = stringMap(object["ownProfiles"] ?? NSNull()) ?? [:]
  }

  private func writeSession() throws {
    var object: [String: Any] = [
      "generation": Int(state.generation),
      "ownProfiles": state.ownProfiles,
      "pendingSignOut": state.pendingSignOut,
      "token": Int(state.token),
    ]
    if let account = state.accountID, let profile = state.profileID {
      object["account"] = account.rawValue
      object["profile"] = profile.rawValue
    } else {
      object["account"] = NSNull()
      object["profile"] = NSNull()
    }
    try writeJSON(object, AccountLayout.session)
  }

  private func visibleActivation() -> Activation {
    guard !state.pendingSignOut else {
      return Activation(token: state.token, accountID: nil, profileID: nil)
    }
    return Activation(token: state.token, accountID: state.accountID, profileID: state.profileID)
  }

  private func nextToken() -> UInt64 {
    let token = state.token &+ 1
    return token == 0 ? 1 : token
  }

  private func admit(_ account: AccountID, _ attempt: AttemptID, _ activation: UInt64) -> Bool {
    !state.pendingSignOut && state.token == activation && state.accountID == account && live[account.rawValue]?.raw == attempt.raw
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

  private func readCapped(_ relative: String) throws -> Data? {
    do {
      return try files.read(relative, maximumBytes: PlanLimits.maxFileBytes)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "access" { throw error }
      if case .io(let reason) = error, reason.hasPrefix("missing") || reason == "size" || reason == "path" { return nil }
      throw error
    }
  }

  private func writeJSON(_ object: Any, _ relative: String) throws {
    try files.write(try JSON.data(from: object), to: relative)
  }
}

private struct SessionState {
  var token: UInt64 = 0
  var generation: UInt64 = 0
  var accountID: AccountID?
  var profileID: ProfileID?
  var ownProfiles: [String: String] = [:]
  var pendingSignOut = false
}

private enum CommitState {
  case absent
  case damaged
  case record(CommitFile)
}

private struct CommitFile {
  var seq: UInt64
  var generation: String
  var floor: PlanVersion
  var profile: String
  var profileSHA256: String
  var sealSHA256: String
  var version: PlanVersion
  var ownProfiles: [String: String]
  var profileRevisions: [String: String]
  var previous: PreviousCommit?
}

private struct PreviousCommit {
  var generation: String
  var floor: PlanVersion
  var profile: String
  var profileSHA256: String
  var sealSHA256: String
  var version: PlanVersion
  var ownProfiles: [String: String]
  var profileRevisions: [String: String]
}

private struct SealFile {
  var generation: String
  var manifestSHA256: String
  var version: PlanVersion
  var profile: String
  var profiles: [String: String]
}

private struct LiveCommit {
  var record: CommitFile
  var seal: SealFile
  var manifest: PlanManifest
  var manifestBytes: Data
  var manifestSHA256: String
}
