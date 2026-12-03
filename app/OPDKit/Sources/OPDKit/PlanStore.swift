import Foundation

/// Installed plans for each account. `commit.json` is the only live record.
public actor PlanStore {
  private let files: DirectoryFileRoot
  private let clock: any OPDClock
  private let maxArtifacts = 32
  private let maxFileBytes = 8_388_608
  private var session = Activation.signedOut
  private var sessionLoaded = false
  private var nextAttempt: UInt64 = 0
  private var live: [String: AttemptID] = [:]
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
    return session
  }

  @discardableResult
  public func setActiveSession(account: AccountID, profile: ProfileID) throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try loadSession()
    let token = nextToken()
    let activation = Activation(token: token, accountID: account, profileID: profile)
    try writeJSON(
      ["token": Int(token), "account": account.rawValue, "profile": profile.rawValue],
      AccountLayout.session
    )
    session = activation
    sessionLoaded = true
    if try files.exists(AccountLayout.pause(account)) { try? files.remove(AccountLayout.pause(account)) }
    if try files.exists(AccountLayout.backoff(account)) { try? files.remove(AccountLayout.backoff(account)) }
    return session
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try loadSession()
    let token = nextToken()
    let activation = Activation(token: token, accountID: nil, profileID: nil)
    try writeJSON(["token": Int(token), "account": NSNull(), "profile": NSNull()], AccountLayout.sessionSignout)
    do {
      try files.renameOver(AccountLayout.sessionSignout, onto: AccountLayout.session)
    } catch {
      session = activation
      sessionLoaded = true
      live.removeAll()
      throw error
    }
    session = activation
    sessionLoaded = true
    live.removeAll()
    return session
  }

  public func versionFloor(for account: AccountID) throws -> PlanVersion? {
    try commit(account)?.floor
  }

  public func installedPlan(for account: AccountID) throws -> InstalledPlan? {
    guard let live = try liveCommit(account) else { return nil }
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
    guard let record = try commit(account) else { return [] }
    var versions: [PlanVersion] = []
    if let live = try liveCommit(account) { versions.append(live.manifest.version) }
    if let previous = record.previous?.generation,
      let seal = try? sealDocument(account, previous),
      !versions.contains(seal.version)
    {
      versions.append(seal.version)
    }
    return versions
  }

  public func profile(account: AccountID, profile: ProfileID) throws -> ProfileAvailability {
    guard let live = try liveCommit(account) else { return .notInstalled }
    guard let digest = live.seal.profiles[profile.rawValue] else { return .notInstalled }
    let path = AccountLayout.profileFile(generationID: live.record.generation, account: account, profile: profile.rawValue)
    let data = try files.read(path)
    guard SHA256.hex(of: data) == digest else { throw StoreFailure.corrupt }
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
    guard let live = try liveCommit(account) else { throw StoreFailure.noPlan }
    guard let artifact = live.manifest.artifacts.first(where: { $0.key == key }) else { throw StoreFailure.missingArtifact }
    guard artifact.byteCount <= maxFileBytes else { throw StoreFailure.corrupt }
    let data = try files.read("\(AccountLayout.generation(account, live.record.generation))/files/\(artifact.path)")
    guard data.count == artifact.byteCount, SHA256.hex(of: data) == artifact.sha256 else { throw StoreFailure.corrupt }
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

  func admitSync() throws -> Admission {
    guard files.protectedStorageAvailable() else { return .deferred }
    try loadSession()
    guard let account = session.accountID, let profile = session.profileID else { return .noSession }
    if try files.exists(AccountLayout.pause(account)) { return .paused(session.token) }
    if let until = try backoffUntil(account), clock.now() < until { return .backedOff(until, session.token) }
    nextAttempt += 1
    let attempt = AttemptID(raw: nextAttempt, generation: UUID().uuidString.lowercased())
    live[account.rawValue] = attempt
    return .started(attempt, session.token, account, profile)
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
    guard manifest.artifacts.count <= maxArtifacts, manifest.artifacts.allSatisfy({ $0.byteCount <= maxFileBytes }) else {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    let current = try commit(account)
    if let current, manifest.version < current.floor {
      return .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
    }
    for artifact in manifest.artifacts {
      guard let bytes = artifacts[artifact.path] else { throw PlanRejection.missing("artifacts.\(artifact.key)") }
      guard bytes.count == artifact.byteCount, SHA256.hex(of: bytes) == artifact.sha256 else {
        let reason = bytes.count == artifact.byteCount ? "hash-mismatch:\(artifact.key)" : "size-mismatch:\(artifact.key)"
        throw PlanRejection(reason: reason, updateNeeded: true, backsOff: true)
      }
      try PlanManifestParser.validate(key: artifact.key, data: bytes)
    }
    let previous = try current.flatMap { try verified($0, account: account) }
    var profiles: [String: String] = [:]
    if let previous {
      for (id, digest) in previous.seal.profiles where id != profile.rawValue {
        profiles[id] = digest
      }
    }
    if case .notFound = download {
      return .rejected(PlanRejection(reason: "ambiguous-profile", updateNeeded: false, backsOff: true))
    }
    guard case .body(let body) = download else {
      return .rejected(PlanRejection(reason: "ambiguous-profile", updateNeeded: false, backsOff: true))
    }
    let parsed = try ProfileDocumentParser.parse(body, profile: profile)
    let digest = SHA256.hex(of: parsed.bytes)
    if let previous,
      previous.manifestSHA256 == SHA256.hex(of: manifestBytes),
      previous.seal.profiles[profile.rawValue] == digest,
      previous.record.profile == profile.rawValue
    {
      try? files.remove(staging)
      try? files.remove(AccountLayout.diagnostic(account))
      try? files.remove(AccountLayout.backoff(account))
      finishAttempt(account, attempt)
      return .unchanged(manifest.version)
    }
    profiles[profile.rawValue] = digest
    for artifact in manifest.artifacts {
      try files.write(artifacts[artifact.path] ?? Data(), to: "\(staging)/files/\(artifact.path)")
    }
    try files.write(parsed.bytes, to: "\(staging)/profile/\(AccountLayout.encode(profile.rawValue)).json")
    if let previous {
      for (id, expected) in profiles where id != profile.rawValue {
        let source = AccountLayout.profileFile(generationID: previous.record.generation, account: account, profile: id)
        let data = try files.read(source)
        guard SHA256.hex(of: data) == expected else { throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true) }
        try files.write(data, to: "\(staging)/profile/\(AccountLayout.encode(id)).json")
      }
    }
    try files.write(manifestBytes, to: "\(staging)/manifest.json")
    guard admit(account, attempt, activation) else {
      try? files.remove(staging)
      return .staleActivation
    }
    var sealedProfiles: [String: String] = [:]
    for (id, sha) in profiles { sealedProfiles[id] = sha }
    let sealObject: [String: Any] = [
      "generation": generation,
      "manifestSHA256": SHA256.hex(of: manifestBytes),
      "profile": profile.rawValue,
      "profiles": sealedProfiles,
      "version": manifest.version.rawValue,
    ]
    try writeJSON(sealObject, "\(staging)/sealed.json")
    afterSeal?(staging)
    try verifyStaged(staging, manifest: manifest, manifestBytes: manifestBytes, profiles: profiles, selected: profile.rawValue)
    let destination = AccountLayout.generation(account, generation)
    try files.rename(staging, to: destination)
    guard admit(account, attempt, activation) else { return .staleActivation }
    let sealBytes = try files.read("\(destination)/sealed.json")
    let floor = current.map { manifest.version > $0.floor ? manifest.version : $0.floor } ?? manifest.version
    let record = CommitFile(
      seq: (current?.seq ?? 0) + 1,
      generation: generation,
      floor: floor,
      profile: profile.rawValue,
      profileSHA256: digest,
      sealSHA256: SHA256.hex(of: sealBytes),
      version: manifest.version,
      previous: current.map { PreviousCommit(generation: $0.generation, floor: $0.floor, profile: $0.profile, profileSHA256: $0.profileSHA256, sealSHA256: $0.sealSHA256) }
    )
    try writeJSON(encode(record), AccountLayout.commitFile(account))
    guard try liveCommit(account) != nil else { return .rejected(PlanRejection.unreadable("unreadable-manifest")) }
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
    selected: String
  ) throws {
    let manifestOnDisk = try files.read("\(directory)/manifest.json")
    guard SHA256.hex(of: manifestOnDisk) == SHA256.hex(of: manifestBytes) else {
      throw PlanRejection.unreadable("unreadable-manifest")
    }
    guard profiles[selected] != nil else {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
    for artifact in manifest.artifacts {
      let data = try files.read("\(directory)/files/\(artifact.path)")
      guard data.count == artifact.byteCount, data.count <= maxFileBytes, SHA256.hex(of: data) == artifact.sha256 else {
        throw PlanRejection(reason: "hash-mismatch:\(artifact.key)", updateNeeded: true, backsOff: true)
      }
      try PlanManifestParser.validate(key: artifact.key, data: data)
    }
    for (id, sha) in profiles {
      guard let profile = ProfileID(id) else { throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true) }
      let data = try files.read("\(directory)/profile/\(AccountLayout.encode(id)).json")
      guard SHA256.hex(of: data) == sha else { throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true) }
      _ = try ProfileDocumentParser.parse(data, profile: profile)
    }
    let seal = try files.read("\(directory)/sealed.json")
    guard let document = parseSeal(seal), document.profiles[selected] == profiles[selected] else {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
  }

  private func liveCommit(_ account: AccountID) throws -> LiveCommit? {
    guard let record = try commit(account) else { return nil }
    if let current = try verified(record, account: account) { return current }
    guard let previous = record.previous else { return nil }
    let earlier = CommitFile(
      seq: record.seq,
      generation: previous.generation,
      floor: previous.floor,
      profile: previous.profile,
      profileSHA256: previous.profileSHA256,
      sealSHA256: previous.sealSHA256,
      version: previous.floor,
      previous: nil
    )
    return try verified(earlier, account: account)
  }

  private func verified(_ record: CommitFile, account: AccountID) throws -> LiveCommit? {
    let directory = AccountLayout.generation(account, record.generation)
    let sealBytes = try files.read("\(directory)/sealed.json")
    guard SHA256.hex(of: sealBytes) == record.sealSHA256, let seal = parseSeal(sealBytes) else { return nil }
    guard seal.generation == record.generation, seal.profile == record.profile else { return nil }
    guard seal.profiles[record.profile] == record.profileSHA256 else { return nil }
    let manifestBytes = try files.read("\(directory)/manifest.json")
    guard SHA256.hex(of: manifestBytes) == seal.manifestSHA256, let manifest = try? PlanManifestParser.parse(manifestBytes) else {
      return nil
    }
    guard manifest.version == seal.version else { return nil }
    let profileData = try files.read(AccountLayout.profileFile(generationID: record.generation, account: account, profile: record.profile))
    guard SHA256.hex(of: profileData) == record.profileSHA256 else { return nil }
    return LiveCommit(record: record, seal: seal, manifest: manifest, manifestBytes: manifestBytes, manifestSHA256: seal.manifestSHA256)
  }

  private func collect(_ account: AccountID, keeping record: CommitFile) throws {
    var keep: Set<String> = [record.generation]
    if let previous = record.previous?.generation { keep.insert(previous) }
    let names = try files.children(AccountLayout.generations(account))
    for name in names where !keep.contains(name) {
      try files.remove(AccountLayout.generation(account, name))
    }
    if try files.exists(AccountLayout.stagingRoot(account)) {
      try? files.remove(AccountLayout.stagingRoot(account))
    }
  }

  private func commit(_ account: AccountID) throws -> CommitFile? {
    let path = AccountLayout.commitFile(account)
    guard try files.exists(path) else { return nil }
    guard let object = try? jsonObject(path) else { throw StoreFailure.corrupt }
    return parseCommit(object)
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
    var previous: PreviousCommit?
    if let nested = JSON.object(object["previous"] ?? NSNull()) {
      guard let generation = JSON.string(nested["generation"] ?? NSNull()),
        AccountLayout.safeGeneration(generation),
        let floorText = JSON.string(nested["floor"] ?? NSNull()),
        let floor = PlanVersion(floorText),
        let profile = JSON.string(nested["profile"] ?? NSNull()),
        let profileSHA = JSON.string(nested["profileSHA256"] ?? NSNull()),
        let sealSHA = JSON.string(nested["sealSHA256"] ?? NSNull())
      else { return nil }
      previous = PreviousCommit(generation: generation, floor: floor, profile: profile, profileSHA256: profileSHA, sealSHA256: sealSHA)
    }
    return CommitFile(
      seq: UInt64(seq),
      generation: generation,
      floor: floor,
      profile: profile,
      profileSHA256: profileSHA,
      sealSHA256: sealSHA,
      version: version,
      previous: previous
    )
  }

  private func encode(_ record: CommitFile) -> [String: Any] {
    var object: [String: Any] = [
      "floor": record.floor.rawValue,
      "generation": record.generation,
      "profile": record.profile,
      "profileSHA256": record.profileSHA256,
      "sealSHA256": record.sealSHA256,
      "seq": Int(record.seq),
      "version": record.version.rawValue,
    ]
    if let previous = record.previous {
      object["previous"] = [
        "floor": previous.floor.rawValue,
        "generation": previous.generation,
        "profile": previous.profile,
        "profileSHA256": previous.profileSHA256,
        "sealSHA256": previous.sealSHA256,
        "seq": 0,
      ]
    }
    return object
  }

  private func sealDocument(_ account: AccountID, _ generation: String) throws -> SealFile? {
    let data = try files.read("\(AccountLayout.generation(account, generation))/sealed.json")
    return parseSeal(data)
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
    if try files.exists(AccountLayout.sessionSignout) {
      let object = try jsonObject(AccountLayout.sessionSignout)
      try? files.renameOver(AccountLayout.sessionSignout, onto: AccountLayout.session)
      try applySession(object)
      sessionLoaded = true
      return
    }
    if try files.exists(AccountLayout.session) {
      try applySession(try jsonObject(AccountLayout.session))
    }
    sessionLoaded = true
  }

  private func applySession(_ object: [String: Any]) throws {
    guard let token = JSON.integer(object["token"] ?? NSNull()), token > 0 else { throw StoreFailure.corrupt }
    let account = (object["account"] as? String).flatMap(AccountID.init)
    let profile = (object["profile"] as? String).flatMap(ProfileID.init)
    guard (account == nil) == (profile == nil) else { throw StoreFailure.corrupt }
    session = Activation(token: UInt64(token), accountID: account, profileID: profile)
  }

  private func nextToken() -> UInt64 {
    let token = session.token &+ 1
    return token == 0 ? 1 : token
  }

  private func admit(_ account: AccountID, _ attempt: AttemptID, _ activation: UInt64) -> Bool {
    session.token == activation && session.accountID == account && live[account.rawValue]?.raw == attempt.raw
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
    let data = try files.read(relative)
    guard let object = try JSON.object(JSON.value(from: data)) else { throw StoreFailure.corrupt }
    return object
  }

  private func writeJSON(_ object: Any, _ relative: String) throws {
    try files.write(try JSON.data(from: object), to: relative)
  }
}

private struct CommitFile {
  var seq: UInt64
  var generation: String
  var floor: PlanVersion
  var profile: String
  var profileSHA256: String
  var sealSHA256: String
  var version: PlanVersion
  var previous: PreviousCommit?
}

private struct PreviousCommit {
  var generation: String
  var floor: PlanVersion
  var profile: String
  var profileSHA256: String
  var sealSHA256: String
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
