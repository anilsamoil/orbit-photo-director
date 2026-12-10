import Foundation

/// One sealed plan file per account. Every read verifies that file for the current session.
public actor PlanStore {
  private let files: DirectoryFileRoot
  private let clock: any OPDClock
  private var state = Active()
  private var loaded = false
  private var nextAttempt: UInt64 = 0
  private var live: [String: AttemptID] = [:]
  private var liveRevision: [String: String] = [:]
  private var afterSeal: (@Sendable (String) -> Void)?
  private var pendingAccountRemoval: String?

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
    try finishAccountRemoval()
    let keepRemoved = state.removed && state.accountID == account && state.profileID == profile && state.revision == revision
    let next = state.token &+ 1 == 0 ? 1 : state.token &+ 1
    state = Active(token: next, accountID: account, profileID: profile, revision: revision, removed: keepRemoved)
    if try files.exists(AccountLayout.pause(account)) { try? files.remove(AccountLayout.pause(account)) }
    if try files.exists(AccountLayout.backoff(account)) { try? files.remove(AccountLayout.backoff(account)) }
    return Activation(token: state.token, accountID: account, profileID: profile)
  }

  public func setOwnProfiles(_ revisions: [ProfileID: String], activation: UInt64) throws {
    try load()
    guard state.token == activation, let profile = state.profileID, let account = state.accountID else {
      throw StoreFailure.io("activation")
    }
    for value in revisions.values { try requireRevision(value) }
    if let revision = revisions[profile] {
      let changed = revision != state.revision || state.removed
      state.revision = revision
      state.removed = false
      if changed {
        state.token = nextToken(state.token)
        try clearHold(account)
      }
      return
    }
    if !state.removed { state.token = nextToken(state.token) }
    state.removed = true
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    try load()
    live.removeAll()
    liveRevision.removeAll()
    let account = state.accountID
    let next = state.token &+ 1 == 0 ? 1 : state.token &+ 1
    state = Active(token: next)
    if let account { pendingAccountRemoval = AccountLayout.accountDirectory(account) }
    try finishAccountRemoval()
    return Activation(token: state.token, accountID: nil, profileID: nil)
  }

  private func finishAccountRemoval() throws {
    guard let directory = pendingAccountRemoval else { return }
    try retry("sign-out") {
      if try files.exists(directory) {
        try files.rename(directory, to: AccountLayout.trashEntry(UUID().uuidString.lowercased()))
      }
    }
    pendingAccountRemoval = nil
  }

  public func versionFloor(for account: AccountID, activation: UInt64) throws -> PlanVersion? {
    guard try readable(activation, account: account) else { return nil }
    guard case .valid(let snapshot) = try accountFile(account) else { return nil }
    return snapshot.manifest.version
  }

  public func readPlan(for account: AccountID, activation: UInt64) throws -> PlanPair? {
    guard try readable(activation, account: account) else { return nil }
    guard let snapshot = try currentPlan(account) else { return nil }
    return describedPair(snapshot)
  }

  public func retainedVersions(for account: AccountID, activation: UInt64) throws -> [PlanVersion] {
    guard let plan = try readPlan(for: account, activation: activation)?.plan else { return [] }
    return [plan.version]
  }

  public func profile(account: AccountID, profile: ProfileID, activation: UInt64) throws -> ProfileAvailability {
    guard try readable(activation, account: account), state.profileID == profile else { return .notInstalled }
    guard let snapshot = try currentPlan(account), snapshot.profile == profile else { return .notInstalled }
    return .document(try ProfileDocumentParser.parse(snapshot.profileBody, profile: profile))
  }

  public func servingSnapshot(activation: UInt64) throws -> ServingSnapshot? {
    if state.token != activation { throw StoreFailure.io("activation") }
    guard let account = state.accountID, let profileID = state.profileID else { return nil }
    guard let snapshot = try currentPlan(account) else { return nil }
    let pair = describedPair(snapshot)
    return ServingSnapshot(
      activation: state.token,
      accountID: account,
      profileID: profileID,
      plan: pair.plan,
      profile: .document(try ProfileDocumentParser.parse(snapshot.profileBody, profile: profileID))
    )
  }

  public func diagnostic(for account: AccountID, activation: UInt64) throws -> PlanDiagnostic? {
    if state.token != activation { throw StoreFailure.io("activation") }
    guard state.accountID == account, state.profileID != nil else { return nil }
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

  func prepareForSync(account: AccountID) throws {
    try load()
    _ = account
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
    sweepLooseTemps(account)
    let revision = state.revision
    nextAttempt += 1
    let attempt = AttemptID(raw: nextAttempt, id: UUID().uuidString.lowercased())
    live[account.rawValue] = attempt
    liveRevision[account.rawValue] = revision
    return .started(attempt, state.token, account, profile, revision)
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
    if manifest.artifacts.contains(where: { PlanManifestParser.profileOwner($0.key).map { $0 != profile.rawValue } ?? false }) {
      return .rejected(PlanRejection(reason: "private-profile", updateNeeded: true, backsOff: false))
    }
    let onDisk = try accountFile(account)
    if case .invalid = onDisk {
      return .rejected(PlanRejection(reason: "invalid-plan", updateNeeded: true, backsOff: false))
    }
    if case .ioError = onDisk {
      return .rejected(PlanRejection(reason: "invalid-plan", updateNeeded: true, backsOff: false))
    }
    let floor: PlanVersion
    switch onDisk {
    case .absent:
      floor = manifest.version
    case .valid(let current):
      floor = manifest.version > current.manifest.version ? manifest.version : current.floor
    case .invalid, .ioError:
      return .rejected(PlanRejection(reason: "invalid-plan", updateNeeded: true, backsOff: false))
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
    let sealed = try PlanCodec.file(
      account: account.rawValue,
      profile: profile.rawValue,
      revision: revision,
      removals: [],
      floor: floor.rawValue,
      payload: payload
    )
    if try planBytesMatch(account, sealed) {
      try files.syncParent(of: AccountLayout.planFile(account))
      finishAttempt(account, attempt)
      try? files.remove(AccountLayout.diagnostic(account))
      try? files.remove(AccountLayout.backoff(account))
      return .unchanged(manifest.version)
    }
    if case .valid(let current) = onDisk, manifest.version <= current.manifest.version {
      return .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
    }
    let temp = AccountLayout.planTemp(account, attempt: attempt.raw)
    try files.write(sealed, to: temp, maximumBytes: PlanLimits.encodedBytes)
    afterSeal?(temp)
    guard try files.read(temp, maximumBytes: PlanLimits.encodedBytes) == sealed else {
      try? files.remove(temp)
      return .rejected(PlanRejection(reason: "hash-mismatch:plan", updateNeeded: true, backsOff: true))
    }
    guard admit(account, attempt, activation), state.revision == revision else {
      try? files.remove(temp)
      return state.revision == revision ? .staleActivation : .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
    }
    try files.renameOver(temp, onto: AccountLayout.planFile(account))
    finishAttempt(account, attempt)
    try? files.remove(AccountLayout.diagnostic(account))
    try? files.remove(AccountLayout.backoff(account))
    try? files.remove(AccountLayout.pause(account))
    return .installed(manifest.version)
  }

  func failAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID, _ rejection: PlanRejection) throws -> AttemptWrite {
    guard admit(account, attempt, activation), liveRevision[account.rawValue] == state.revision, !state.removed else {
      return .superseded
    }
    try? files.remove(AccountLayout.planTemp(account, attempt: attempt.raw))
    try writeDiagnostic(rejection, account)
    if rejection.backsOff { try writeBackoff(account) }
    finishAttempt(account, attempt)
    return .applied
  }

  func pauseAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID) throws -> AttemptWrite {
    guard admit(account, attempt, activation), liveRevision[account.rawValue] == state.revision, !state.removed else {
      return .superseded
    }
    try writeJSON(["reason": "unauthorized"], AccountLayout.pause(account))
    try writeDiagnostic(PlanRejection(reason: "unauthorized", updateNeeded: false, backsOff: false), account)
    finishAttempt(account, attempt)
    return .applied
  }

  func discardAttempt(account: AccountID, attempt: AttemptID) {
    try? files.remove(AccountLayout.planTemp(account, attempt: attempt.raw))
  }

  private func nextToken(_ token: UInt64) -> UInt64 {
    token &+ 1 == 0 ? 1 : token &+ 1
  }

  private func readable(_ activation: UInt64, account: AccountID) throws -> Bool {
    if state.token != activation { throw StoreFailure.io("activation") }
    return state.accountID == account && state.profileID != nil
  }

  private func currentPlan(_ account: AccountID) throws -> Snapshot? {
    guard state.accountID == account, let profile = state.profileID, !state.removed, state.revision.isEmpty == false else {
      return nil
    }
    guard case .valid(let snapshot) = try accountFile(account) else { return nil }
    guard snapshot.profile == profile, snapshot.revision == state.revision else { return nil }
    return snapshot
  }

  private func accountFile(_ account: AccountID) throws -> AccountFile {
    let path = AccountLayout.planFile(account)
    do {
      guard try files.exists(path) else { return .absent }
      let data = try files.read(path, maximumBytes: PlanLimits.encodedBytes)
      guard let snapshot = try? PlanCodec.decode(data, account: account) else { return .invalid }
      return .valid(snapshot)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "access" { throw error }
      if case .io(let reason) = error, reason == "not-regular" || reason == "symlink" || reason == "notdir" {
        return .invalid
      }
      return .ioError
    }
  }

  private func clearHold(_ account: AccountID) throws {
    if try files.exists(AccountLayout.pause(account)) { try files.remove(AccountLayout.pause(account)) }
    if try files.exists(AccountLayout.backoff(account)) { try files.remove(AccountLayout.backoff(account)) }
  }

  private func planBytesMatch(_ account: AccountID, _ file: Data) throws -> Bool {
    let path = AccountLayout.planFile(account)
    do {
      guard try files.exists(path) else { return false }
      return try files.read(path, maximumBytes: PlanLimits.encodedBytes) == file
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "access" { throw error }
      return false
    }
  }

  private func describedPair(_ snapshot: Snapshot) -> PlanPair {
    var artifacts: [String: Data] = [:]
    for artifact in snapshot.manifest.artifacts {
      if let owner = PlanManifestParser.profileOwner(artifact.key), owner != snapshot.profile.rawValue { continue }
      guard let data = snapshot.artifacts[artifact.path] else { continue }
      artifacts[artifact.key] = data
    }
    return PlanPair(plan: described(snapshot), artifacts: artifacts)
  }

  private func described(_ snapshot: Snapshot) -> InstalledPlan {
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

  private func retry(_ reason: String, _ body: () throws -> Void) throws {
    var last = StoreFailure.io(reason)
    for _ in 0..<3 {
      do {
        try body()
        return
      } catch let error as StoreFailure {
        last = error
      } catch {
        last = StoreFailure.io(reason)
      }
    }
    throw last
  }

  private func sweepLooseTemps(_ account: AccountID) {
    sweepRegularTemps(in: AccountLayout.accountDirectory(account))
    sweepRegularTemps(in: AccountLayout.trashDirectory)
    sweepRegularTemps(in: AccountLayout.outboxDirectory(account: account))
  }

  private func sweepRegularTemps(in directory: String) {
    guard (try? files.exists(directory)) == true else { return }
    for name in (try? files.children(directory)) ?? [] where AccountLayout.isHiddenTemp(name) {
      let path = "\(directory)/\(name)"
      guard (try? files.isRegularFile(path)) == true else { continue }
      try? files.remove(path)
    }
  }

  private func load() throws {
    if loaded { return }
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    loaded = true
  }

  private func requireRevision(_ revision: String) throws {
    if revision.isEmpty || AccountLayout.containsNUL(revision) { throw StoreFailure.io("revision") }
  }

  private func admit(_ account: AccountID, _ attempt: AttemptID, _ activation: UInt64) -> Bool {
    state.token == activation && state.accountID == account && live[account.rawValue] == attempt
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
    let reason = rejection.reason.contains("profiles/") ? "private-profile" : rejection.reason
    try writeJSON(["reason": reason, "updateNeeded": rejection.updateNeeded, "recordedAt": millis], AccountLayout.diagnostic(account))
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

enum AccountFile {
  case absent
  case valid(Snapshot)
  case invalid
  case ioError
}

struct Snapshot {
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
    account: String,
    profile: String,
    revision: String,
    removals: [String],
    floor: String,
    payload: Data
  ) throws -> Data {
    var body = Data()
    append(&body, Data(account.utf8))
    append(&body, Data(profile.utf8))
    append(&body, Data(revision.utf8))
    var listed = Data()
    put(&listed, UInt32(removals.count))
    body.append(listed)
    for removal in removals { append(&body, Data(removal.utf8)) }
    append(&body, Data(floor.utf8))
    append(&body, payload)
    let magic = Data("OPD1".utf8)
    let digest = SHA256.digest(magic + body)
    guard digest.count == 32 else { throw StoreFailure.corrupt }
    var out = magic
    out.append(contentsOf: digest)
    out.append(body)
    return out
  }

  static func decode(_ data: Data, account: AccountID) throws -> Snapshot? {
    guard data.count >= 36 else { return nil }
    let magic = Data(data.prefix(4))
    guard magic == Data("OPD1".utf8) else { return nil }
    let sealBytes = data.subdata(in: 4..<36)
    let body = data.subdata(in: 36..<data.count)
    guard SHA256.digest(magic + body) == [UInt8](sealBytes) else { return nil }
    var cursor = Cursor(body)
    let owner = try cursor.string()
    let profileName = try cursor.string()
    let revision = try cursor.string()
    let removalCount = try cursor.u32()
    var removals: [String] = []
    for _ in 0..<removalCount { removals.append(try cursor.string()) }
    let floorText = try cursor.string()
    let payload = try cursor.block()
    guard cursor.finished else { return nil }
    guard owner == account.rawValue, !revision.isEmpty, !AccountLayout.containsNUL(revision) else { return nil }
    guard let profile = ProfileID(profileName), let floor = PlanVersion(floorText) else { return nil }
    if removals.contains(profile.rawValue) { return nil }
    var payloadCursor = Cursor(payload)
    let manifestBytes = try payloadCursor.block()
    let profileBody = try payloadCursor.block()
    let manifest: PlanManifest
    do {
      manifest = try PlanManifestParser.parse(manifestBytes)
    } catch let rejection as PlanRejection where rejection.reason.hasPrefix("missing-field:") {
      return nil
    }
    guard manifest.version <= floor else { return nil }
    let count = try payloadCursor.u32()
    var artifacts: [String: Data] = [:]
    for _ in 0..<count {
      let path = try payloadCursor.string()
      let bytes = try payloadCursor.block()
      artifacts[path] = bytes
    }
    guard payloadCursor.finished else { return nil }
    for artifact in manifest.artifacts {
      if let owner = PlanManifestParser.profileOwner(artifact.key), owner != profile.rawValue { continue }
      guard let stored = artifacts[artifact.path], stored.count == artifact.byteCount, SHA256.hex(of: stored) == artifact.sha256 else {
        return nil
      }
    }
    let document = try ProfileDocumentParser.parse(profileBody, profile: profile)
    _ = document
    return Snapshot(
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

}
