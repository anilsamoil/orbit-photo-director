import Foundation

/// One sealed plan file per account. Reads use the in-memory snapshot from that file.
public actor PlanStore {
  private let files: DirectoryFileRoot
  private let clock: any OPDClock
  private var state = Active()
  private var loaded = false
  private var nextAttempt: UInt64 = 0
  private var live: [String: AttemptID] = [:]
  private var liveRevision: [String: String] = [:]
  private var cache: [String: Snapshot] = [:]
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
  public func setActiveSession(account: AccountID, profile: ProfileID, revision: String) throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try load()
    try requireRevision(revision)
    let next = state.token &+ 1 == 0 ? 1 : state.token &+ 1
    state = Active(token: next, accountID: account, profileID: profile, revision: revision, removed: false)
    if try files.exists(AccountLayout.pause(account)) { try? files.remove(AccountLayout.pause(account)) }
    if try files.exists(AccountLayout.backoff(account)) { try? files.remove(AccountLayout.backoff(account)) }
    return Activation(token: state.token, accountID: account, profileID: profile)
  }

  public func setOwnProfiles(_ revisions: [ProfileID: String]) throws {
    try load()
    guard let profile = state.profileID else { throw StoreFailure.io("session") }
    for value in revisions.values { try requireRevision(value) }
    if let revision = revisions[profile] {
      state.revision = revision
      state.removed = false
    } else {
      state.removed = true
    }
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    try load()
    live.removeAll()
    liveRevision.removeAll()
    guard let account = state.accountID else {
      return Activation(token: state.token, accountID: nil, profileID: nil)
    }
    let saved = state
    state.accountID = nil
    state.profileID = nil
    let directory = AccountLayout.accountDirectory(account)
    do {
      if try files.exists(directory) {
        let entry = UUID().uuidString.lowercased()
        try files.rename(directory, to: AccountLayout.trashEntry(entry))
      }
    } catch {
      state = saved
      throw error
    }
    cache.removeValue(forKey: account.rawValue)
    state.token = state.token &+ 1 == 0 ? 1 : state.token &+ 1
    state.revision = ""
    state.removed = false
    return Activation(token: state.token, accountID: nil, profileID: nil)
  }

  public func versionFloor(for account: AccountID) throws -> PlanVersion? {
    if let snapshot = try verified(account) { return snapshot.floor }
    let path = AccountLayout.planFile(account)
    do {
      guard try files.exists(path) else { return nil }
      let data = try files.read(path, maximumBytes: PlanLimits.maxFileBytes * PlanLimits.maxArtifacts)
      return PlanCodec.declaredFloor(data, account: account)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "access" { throw error }
      return nil
    }
  }

  public func installedPlan(for account: AccountID) throws -> InstalledPlan? {
    guard let snapshot = try served(account) else { return nil }
    var hashes: [String: String] = [:]
    for artifact in snapshot.manifest.artifacts { hashes[artifact.key] = artifact.sha256 }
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
    guard let snapshot = try served(account), snapshot.profile == profile else { return .notInstalled }
    return .document(try ProfileDocumentParser.parse(snapshot.profileBody, profile: profile))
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
    guard let snapshot = try served(account) else { throw StoreFailure.noPlan }
    guard let artifact = snapshot.manifest.artifacts.first(where: { $0.key == key }) else { throw StoreFailure.missingArtifact }
    guard let data = snapshot.artifacts[artifact.path] else { throw StoreFailure.noPlan }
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
    try? files.retryPendingSyncs()
    try sweep()
  }

  func boundRevision(account: AccountID, profile: ProfileID) -> String? {
    guard state.accountID == account, state.profileID == profile, !state.revision.isEmpty, !state.removed else { return nil }
    return state.revision
  }

  func admitSync() throws -> Admission {
    guard files.protectedStorageAvailable() else { return .deferred }
    try load()
    guard let account = state.accountID, let profile = state.profileID else { return .noSession }
    guard !state.revision.isEmpty, !state.removed else {
      return .noSession
    }
    if try files.exists(AccountLayout.pause(account)) { return .paused(state.token) }
    if let until = try backoffUntil(account), clock.now() < until { return .backedOff(until, state.token) }
    try prepareForSync()
    nextAttempt += 1
    let attempt = AttemptID(raw: nextAttempt, generation: UUID().uuidString.lowercased())
    live[account.rawValue] = attempt
    liveRevision[account.rawValue] = state.revision
    return .started(attempt, state.token, account, profile)
  }

  func publish(
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID,
    profile: ProfileID,
    revision: String,
    manifestBytes: Data,
    artifacts: [String: Data],
    profileBody: Data
  ) throws -> CommitEffect {
    guard admit(account, attempt, activation) else {
      try? files.remove(AccountLayout.planTemp(account, attempt: attempt.raw))
      return .staleActivation
    }
    if state.revision != revision || state.removed {
      try? files.remove(AccountLayout.planTemp(account, attempt: attempt.raw))
      return .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
    }
    let manifest: PlanManifest
    do { manifest = try PlanManifestParser.parse(manifestBytes) }
    catch let rejection as PlanRejection { return .rejected(rejection) }
    if let floor = try versionFloor(for: account), manifest.version < floor {
      return .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
    }
    var bodies: [(String, Data)] = []
    for artifact in manifest.artifacts {
      guard let body = artifacts[artifact.path] else { return .rejected(PlanRejection.missing("artifacts.\(artifact.key)")) }
      if AccountLayout.containsNUL(artifact.path) { return .rejected(PlanRejection.unreadable("nul")) }
      guard body.count == artifact.byteCount, body.count <= PlanLimits.maxFileBytes, SHA256.hex(of: body) == artifact.sha256 else {
        let reason = body.count == artifact.byteCount ? "hash-mismatch:\(artifact.key)" : "size-mismatch:\(artifact.key)"
        return .rejected(PlanRejection(reason: reason, updateNeeded: true, backsOff: true))
      }
      try PlanManifestParser.validate(key: artifact.key, data: body)
      bodies.append((artifact.path, body))
    }
    let parsed = try ProfileDocumentParser.parse(profileBody, profile: profile)
    let payload = PlanCodec.payload(manifest: manifestBytes, profile: parsed.bytes, artifacts: bodies)
    let seal = SHA256.hex(of: payload)
    let floor = (try verified(account)).map { manifest.version > $0.floor ? manifest.version : $0.floor } ?? manifest.version
    if let current = try verified(account), current.seal == seal, current.revision == revision, current.profile == profile {
      finishAttempt(account, attempt)
      try? files.remove(AccountLayout.diagnostic(account))
      try? files.remove(AccountLayout.backoff(account))
      return .unchanged(manifest.version)
    }
    let file = try PlanCodec.file(
      seal: Data(SHA256.digest(payload)),
      account: account.rawValue,
      profile: profile.rawValue,
      revision: revision,
      removals: [],
      floor: floor.rawValue,
      payload: payload
    )
    let temp = AccountLayout.planTemp(account, attempt: attempt.raw)
    try files.write(file, to: temp)
    afterSeal?(temp)
    guard try files.read(temp, maximumBytes: file.count + 1) == file else {
      try? files.remove(temp)
      return .rejected(PlanRejection(reason: "hash-mismatch:plan", updateNeeded: true, backsOff: true))
    }
    guard admit(account, attempt, activation), state.revision == revision else {
      try? files.remove(temp)
      return state.revision == revision ? .staleActivation : .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
    }
    try files.renameOver(temp, onto: AccountLayout.planFile(account))
    let snapshot = Snapshot(
      seal: seal,
      account: account,
      profile: profile,
      revision: revision,
      floor: floor,
      manifest: manifest,
      manifestBytes: manifestBytes,
      artifacts: Dictionary(uniqueKeysWithValues: bodies),
      profileBody: parsed.bytes
    )
    cache[account.rawValue] = snapshot
    finishAttempt(account, attempt)
    try? files.remove(AccountLayout.diagnostic(account))
    try? files.remove(AccountLayout.backoff(account))
    try? files.remove(AccountLayout.pause(account))
    return .installed(manifest.version)
  }

  func failAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID, _ rejection: PlanRejection) throws -> AttemptWrite {
    guard admit(account, attempt, activation) else { return .superseded }
    try? files.remove(AccountLayout.planTemp(account, attempt: attempt.raw))
    try writeDiagnostic(rejection, account)
    if rejection.backsOff { try writeBackoff(account) }
    finishAttempt(account, attempt)
    return .applied
  }

  func pauseAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID) throws -> AttemptWrite {
    guard admit(account, attempt, activation) else { return .superseded }
    guard liveRevision[account.rawValue] == state.revision else { return .superseded }
    try writeJSON(["reason": "unauthorized"], AccountLayout.pause(account))
    try writeDiagnostic(PlanRejection(reason: "unauthorized", updateNeeded: false, backsOff: false), account)
    finishAttempt(account, attempt)
    return .applied
  }

  func discardStaging(account: AccountID, attempt: AttemptID) {
    try? files.remove(AccountLayout.planTemp(account, attempt: attempt.raw))
  }

  private func served(_ account: AccountID) throws -> Snapshot? {
    guard let snapshot = try verified(account) else { return nil }
    guard state.accountID != account || (!state.removed && state.profileID == snapshot.profile && state.revision == snapshot.revision) else {
      return nil
    }
    return snapshot
  }

  private func verified(_ account: AccountID) throws -> Snapshot? {
    if let cached = cache[account.rawValue] { return cached }
    let path = AccountLayout.planFile(account)
    let data: Data
    do {
      guard try files.exists(path) else { return nil }
      data = try files.read(path, maximumBytes: PlanLimits.maxFileBytes * PlanLimits.maxArtifacts)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "access" { throw error }
      if case .io(let reason) = error, reason == "not-regular" || reason == "symlink" || reason == "notdir" {
        quarantine(path)
      }
      return nil
    }
    guard let snapshot = try? PlanCodec.decode(data, account: account) else { return nil }
    cache[account.rawValue] = snapshot
    return snapshot
  }

  private func quarantine(_ path: String) {
    let name = UUID().uuidString.lowercased()
    try? files.rename(path, to: AccountLayout.trashEntry(name))
  }

  private func sweep() throws {
    if try files.exists(AccountLayout.trashDirectory) {
      try? files.remove(AccountLayout.trashDirectory)
    }
    guard let account = state.accountID, try files.exists(AccountLayout.accountDirectory(account)) else { return }
    for name in try files.children(AccountLayout.accountDirectory(account)) where name.hasPrefix("plan.") && name.hasSuffix(".tmp") {
      if AccountLayout.containsNUL(name) { continue }
      try? files.remove("\(AccountLayout.accountDirectory(account))/\(name)")
    }
  }

  private func load() throws {
    if loaded { return }
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try sweep()
    loaded = true
  }

  private func requireRevision(_ revision: String) throws {
    if revision.isEmpty || AccountLayout.containsNUL(revision) { throw StoreFailure.io("revision") }
  }

  private func admit(_ account: AccountID, _ attempt: AttemptID, _ activation: UInt64) -> Bool {
    state.token == activation && state.accountID == account && live[account.rawValue]?.raw == attempt.raw
  }

  private func finishAttempt(_ account: AccountID, _ attempt: AttemptID) {
    if live[account.rawValue]?.raw == attempt.raw {
      live[account.rawValue] = nil
      liveRevision[account.rawValue] = nil
    }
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

  private func writeJSON(_ object: Any, _ relative: String) throws {
    try files.write(try JSON.data(from: object), to: relative)
  }
}

private struct Active {
  var token: UInt64 = 0
  var accountID: AccountID?
  var profileID: ProfileID?
  var revision: String = ""
  var removed = false
}

struct Snapshot {
  var seal: String
  var account: AccountID
  var profile: ProfileID
  var revision: String
  var floor: PlanVersion
  var manifest: PlanManifest
  var manifestBytes: Data
  var artifacts: [String: Data]
  var profileBody: Data
}

enum PlanCodec {
  static func payload(manifest: Data, profile: Data, artifacts: [(String, Data)]) -> Data {
    var out = Data()
    append(&out, manifest)
    append(&out, profile)
    var count = Data()
    put(&count, UInt32(artifacts.count))
    out.append(count)
    for (path, body) in artifacts.sorted(by: { $0.0 < $1.0 }) {
      append(&out, Data(path.utf8))
      append(&out, body)
    }
    return out
  }

  static func file(
    seal: Data,
    account: String,
    profile: String,
    revision: String,
    removals: [String],
    floor: String,
    payload: Data
  ) throws -> Data {
    var out = Data("OPD1".utf8)
    guard seal.count == 32 else { throw StoreFailure.corrupt }
    out.append(seal)
    append(&out, Data(account.utf8))
    append(&out, Data(profile.utf8))
    append(&out, Data(revision.utf8))
    var listed = Data()
    put(&listed, UInt32(removals.count))
    out.append(listed)
    for removal in removals { append(&out, Data(removal.utf8)) }
    append(&out, Data(floor.utf8))
    append(&out, payload)
    return out
  }

  static func declaredFloor(_ data: Data, account: AccountID) -> PlanVersion? {
    var cursor = Cursor(data)
    guard (try? cursor.take(4)) == Data("OPD1".utf8) else { return nil }
    guard (try? cursor.take(32)) != nil else { return nil }
    guard let owner = try? cursor.string(), owner == account.rawValue else { return nil }
    guard (try? cursor.string()) != nil, (try? cursor.string()) != nil else { return nil }
    guard let removalCount = try? cursor.u32(), removalCount < 1024 else { return nil }
    for _ in 0..<removalCount {
      guard (try? cursor.string()) != nil else { return nil }
    }
    guard let floorText = try? cursor.string(), let floor = PlanVersion(floorText) else { return nil }
    return floor
  }

  static func decode(_ data: Data, account: AccountID) throws -> Snapshot? {
    var cursor = Cursor(data)
    guard try cursor.take(4) == Data("OPD1".utf8) else { return nil }
    let sealBytes = try cursor.take(32)
    let owner = try cursor.string()
    let profileName = try cursor.string()
    let revision = try cursor.string()
    let removalCount = try cursor.u32()
    var removals: [String] = []
    for _ in 0..<removalCount { removals.append(try cursor.string()) }
    let floorText = try cursor.string()
    let payload = try cursor.block()
    guard cursor.finished else { return nil }
    guard SHA256.digest(payload) == [UInt8](sealBytes) else { return nil }
    guard owner == account.rawValue, !revision.isEmpty, !AccountLayout.containsNUL(revision) else { return nil }
    guard let profile = ProfileID(profileName), let floor = PlanVersion(floorText) else { return nil }
    if removals.contains(profile.rawValue) { return nil }
    var body = Cursor(payload)
    let manifestBytes = try body.block()
    let profileBody = try body.block()
    let manifest = try PlanManifestParser.parse(manifestBytes)
    guard manifest.version <= floor else { return nil }
    let count = try body.u32()
    var artifacts: [String: Data] = [:]
    for _ in 0..<count {
      let path = try body.string()
      let bytes = try body.block()
      artifacts[path] = bytes
    }
    guard body.finished else { return nil }
    for artifact in manifest.artifacts {
      guard let stored = artifacts[artifact.path], stored.count == artifact.byteCount, SHA256.hex(of: stored) == artifact.sha256 else {
        return nil
      }
    }
    let document = try ProfileDocumentParser.parse(profileBody, profile: profile)
    _ = document
    return Snapshot(
      seal: SHA256.hex(of: payload),
      account: account,
      profile: profile,
      revision: revision,
      floor: floor,
      manifest: manifest,
      manifestBytes: manifestBytes,
      artifacts: artifacts,
      profileBody: profileBody
    )
  }

  private static func append(_ out: inout Data, _ chunk: Data) {
    var prefix = Data()
    put(&prefix, UInt32(chunk.count))
    out.append(prefix)
    out.append(chunk)
  }

  private static func put(_ out: inout Data, _ value: UInt32) {
    out.append(UInt8((value >> 24) & 0xff))
    out.append(UInt8((value >> 16) & 0xff))
    out.append(UInt8((value >> 8) & 0xff))
    out.append(UInt8(value & 0xff))
  }
}

private struct Cursor {
  var data: Data
  var index = 0

  init(_ data: Data) { self.data = data }

  var finished: Bool { index == data.count }

  mutating func take(_ count: Int) throws -> Data {
    guard count >= 0, index + count <= data.count else { throw StoreFailure.corrupt }
    let out = data.subdata(in: index..<(index + count))
    index += count
    return out
  }

  mutating func u32() throws -> Int {
    let raw = try take(4)
    return raw.reduce(0) { ($0 << 8) | Int($1) }
  }

  mutating func block() throws -> Data {
    let count = try u32()
    return try take(count)
  }

  mutating func string() throws -> String {
    let raw = try block()
    if raw.contains(0) { throw StoreFailure.io("nul") }
    guard let text = String(data: raw, encoding: .utf8) else { throw StoreFailure.corrupt }
    return text
  }

  mutating func rest() throws -> Data {
    try take(data.count - index)
  }
}
