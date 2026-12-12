import Foundation
import Synchronization
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif
@testable import OPDKit
import Testing

func sealPlanted(_ root: DirectoryFileRoot, _ account: AccountID, _ bytes: Data) throws {
  var object = try JSONSerialization.jsonObject(with: try root.read(AccountLayout.authorizationRecord(account))) as? [String: Any] ?? [:]
  object["seal"] = SHA256.hex(of: bytes)
  try root.write(try JSONSerialization.data(withJSONObject: object), to: AccountLayout.authorizationRecord(account))
}

func plantPending(
  _ root: DirectoryFileRoot,
  _ account: AccountID,
  generation: Int,
  transition: Int,
  installation: String,
  json: Data
) throws {
  let digest = SHA256.hex(of: json)
  let predecessor = String(repeating: "0", count: 64)
  try root.write(
    Data("\(generation) \(transition) \(installation) \(digest) \(predecessor)\n".utf8),
    to: AccountLayout.authorizationPending(account)
  )
}

func scopedOutcome(
  _ root: DirectoryFileRoot,
  _ account: AccountID,
  kind: String,
  profile: String,
  generation: UInt64,
  revision: String
) throws -> String {
  let text = String(decoding: try root.read(AccountLayout.generationFile(account)), as: UTF8.self)
  let installation = String(text.split(separator: " ").first ?? "")
  return AccountLayout.outcome(
    account,
    kind: kind,
    installation: installation,
    generation: generation,
    profile: profile,
    revision: revision
  )
}

@Test("a stale attempt cannot remove the new attempt's temp file")
func staleAttemptLeavesTheNewTempFile() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  guard case .started(let stale, let token, _, _, _) = try await opened.store.admitSync() else {
    Issue.record("the first attempt was not admitted")
    return
  }
  guard case .started(let fresh, _, _, _, _) = try await opened.store.admitSync() else {
    Issue.record("the second attempt was not admitted")
    return
  }
  let stalePath = try #require(await opened.store.stagingPath(stale))
  let freshPath = try #require(await opened.store.stagingPath(fresh))
  try opened.root.write(Data("stale".utf8), to: stalePath)
  try opened.root.write(Data("fresh".utf8), to: freshPath)
  let effect = try await opened.store.publish(
    attempt: stale,
    activation: token,
    account: account,
    profile: profile,
    revision: "1",
    manifestBytes: Data(),
    artifacts: [:],
    profileBody: Data()
  )
  #expect(effect == .staleActivation)
  #expect(await opened.store.stagingPath(stale) == nil)
  #expect(try opened.root.exists(stalePath) == true)
  #expect(try opened.root.read(freshPath) == Data("fresh".utf8))
}

@Test("a 401 from a stale revision does not pause the newer revision")
func staleUnauthorizedDoesNotPauseTheNewerRevision() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  guard case .started(let attempt, let token, _, _, _) = try await opened.store.admitSync() else {
    Issue.record("the attempt was not admitted")
    return
  }
  try await opened.store.setOwnProfiles([profile: "2"], activation: token)
  #expect(try await opened.store.pauseAttempt(attempt, token, account) == .superseded)
  #expect(try opened.root.exists(AccountLayout.pause(account)) == false)
}

@Test("a nil revision is rejected and is not stored as empty")
func nilRevisionIsRejected() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  await #expect(throws: StoreFailure.io("revision")) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "")
  }
  await #expect(throws: StoreFailure.io("revision")) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "\u{0}")
  }
  #expect(try await opened.store.activation().accountID == nil)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await #expect(throws: StoreFailure.io("revision")) {
    try await opened.store.setOwnProfiles([profile: ""], activation: try await opened.store.activation().token)
  }
  #expect(try await opened.store.activation().accountID == account)
}

@Test("sign-out of a fresh store does nothing")
func freshStoreSignOutIsANoOp() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  #expect(try await opened.store.clearActiveSession().accountID == nil)
  #expect(!FileManager.default.fileExists(atPath: opened.url.appendingPathComponent(AccountLayout.trashDirectory).path))
  #expect(try await opened.store.activation().accountID == nil)
}

@Test("sign-out leaves the outbox and removes the account plan folder")
func signOutLeavesTheOutbox() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let relative = "\(AccountLayout.outboxDirectory(account: account))/entry.json"
  try opened.root.write(Data("pending".utf8), to: relative)
  try await opened.store.clearActiveSession()
  #expect(try opened.root.read(relative) == Data("pending".utf8))
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)) == false)
  #expect(try await opened.store.activation().accountID == nil)
}

@Test("a non-file at the plan path stays in place and serves the baseline")
func nonFilePlanPathStaysInPlace() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let plan = opened.url.appendingPathComponent(AccountLayout.planFile(account))
  try FileManager.default.createDirectory(at: plan, withIntermediateDirectories: true)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: try requireProfile("alpha"), revision: "1")
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
  #expect(FileManager.default.fileExists(atPath: plan.path))
  #expect(FileManager.default.fileExists(atPath: opened.url.appendingPathComponent(AccountLayout.trashDirectory).path) == false)
}

@Test("bookkeeping after the plan rename cannot fail the plan")
func postCommitBookkeepingCannotFailThePlan() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(first, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  opened.root.probe.set { event in
    if case .beforeRemove(let path) = event, path.contains("/\(AccountLayout.pathToken("diagnostic")).") {
      throw StoreFailure.io("bookkeeping")
    }
  }
  #expect(try await engine.sync(.timer) == .installed(second.version, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == second.version)
}

@Test("a removal drops the snapshot and the old revision cannot bring it back")
func removalDropsTheSnapshot() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let activation = try await opened.store.activation().token
  await #expect(throws: StoreFailure.io("activation")) {
    try await opened.store.setOwnProfiles([:], activation: activation &+ 1)
  }
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == fixture.version)
  guard case .started(let attempt, let attemptToken, _, _, let revision) = try await opened.store.admitSync() else {
    Issue.record("the attempt was not admitted")
    return
  }
  try await opened.store.setOwnProfiles([:], activation: activation)
  let dropped = try await opened.store.publish(
    attempt: attempt,
    activation: attemptToken,
    account: account,
    profile: profile,
    revision: revision,
    manifestBytes: fixture.manifest,
    artifacts: fixture.artifacts,
    profileBody: fixture.profile
  )
  #expect(dropped == .staleActivation)
  #expect(FileManager.default.fileExists(atPath: opened.url.appendingPathComponent(AccountLayout.planFile(account)).path))
  await #expect(throws: StoreFailure.io("activation")) {
    _ = try await opened.store.readPlan(for: account, activation: activation)
  }
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan == nil)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.artifacts["track"] == nil)
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == nil)
  let closed = PlanStore(root: opened.root, clock: opened.clock)
  try await closed.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await closed.readPlan(for: account, activation: try await closed.activation().token) == nil)
  #expect(try await closed.versionFloor(for: account, activation: try await closed.activation().token) == nil)
  #expect(FileManager.default.fileExists(atPath: opened.url.appendingPathComponent(AccountLayout.planFile(account)).path))
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan == nil)
  #expect(try await engine.sync(.timer) == .noActiveSession)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  #expect(try await engine.sync(.foreground) == .installed(fixture.version, activation: try await opened.store.activation().token))
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == fixture.version)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token) == nil)
  #expect(try await reopened.versionFloor(for: account, activation: try await reopened.activation().token) == nil)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  await transport.prepare(newer, account: account, profile: profile)
  #expect(try await engine.sync(.foreground) == .installed(newer.version, activation: try await opened.store.activation().token))
  let handle = try #require(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token))
  #expect(handle.plan.version == newer.version)
  #expect(try handle.artifacts["track"] == knownTrack)
}

@Test("the encoded-size budget stops a streaming write and read")
func encodedSizeBudgetStopsTheStream() throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  #expect(PlanLimits.encodedBytes == PlanLimits.maxArtifacts * PlanLimits.maxFileBytes)
  #expect(throws: StoreFailure.io("size")) {
    try opened.root.write(Data(repeating: 1, count: 8), to: "over.bin", maximumBytes: 4)
  }
  try opened.root.write(Data(repeating: 2, count: 8), to: "eight.bin", maximumBytes: 8)
  #expect(throws: StoreFailure.io("size")) {
    _ = try opened.root.read("eight.bin", maximumBytes: 4)
  }
}

@Test("a fifo at the plan path does not block and stays in place")
func fifoPlanPathStaysInPlace() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let plan = opened.url.appendingPathComponent(AccountLayout.planFile(account))
  try FileManager.default.createDirectory(at: plan.deletingLastPathComponent(), withIntermediateDirectories: true)
  #expect(mkfifo(plan.path, S_IRUSR | S_IWUSR) == 0)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan == nil)
  #expect(FileManager.default.fileExists(atPath: plan.path))
}

@Test("sign-out finishes when the account directory holds a writerless fifo or a symlink")
func signOutRemovesAFifoAndASymlink() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let directory = opened.url.appendingPathComponent(AccountLayout.accountDirectory(account))
  let fifo = directory.appendingPathComponent("pipe")
  #expect(mkfifo(fifo.path, S_IRUSR | S_IWUSR) == 0)
  #expect(symlink("pipe", directory.appendingPathComponent("link").path) == 0)
  let nested = directory.appendingPathComponent("nested")
  try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: true)
  #expect(symlink("pipe", nested.appendingPathComponent("inner").path) == 0)
  #expect(symlink(nested.path, directory.appendingPathComponent("dirlink").path) == 0)
  let finished = DispatchSemaphore(value: 0)
  let task = Task.detached(executorPreference: DiskProbeExecutor()) {
    defer { finished.signal() }
    return try await opened.store.clearActiveSession()
  }
  let completed = await withCheckedContinuation { continuation in
    DispatchQueue.global().async {
      continuation.resume(returning: finished.wait(timeout: .now() + 5) == .success)
    }
  }
  try #require(completed)
  let result = try? await task.value
  #expect(result != nil)
  #expect(FileManager.default.fileExists(atPath: directory.path) == false)
  #expect(try !opened.root.exists(AccountLayout.trashEntry("\(AccountLayout.encode(account.rawValue))-1")))
}

@Test("an admitted sync removes only this account's regular hidden temps, plus loose temps in trash and its outbox")
func reopenSweepsTypedTempsAndTrash() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let other = try requireAccount("other")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data(#"{"reason":"unauthorized"}"#.utf8), to: try scopedOutcome(opened.root, account, kind: "pause", profile: profile.rawValue, generation: 1, revision: "1"))
  guard case .started = try await opened.store.admitSync() else {
    Issue.record("an unbound pause paused admission")
    return
  }
  let hidden = AccountLayout.hiddenTemp()
  let otherHidden = AccountLayout.hiddenTemp()
  let trashHidden = AccountLayout.hiddenTemp()
  let outboxHidden = AccountLayout.hiddenTemp()
  let otherOutboxHidden = AccountLayout.hiddenTemp()
  let directoryName = AccountLayout.hiddenTemp()
  try opened.root.write(Data("h".utf8), to: "\(AccountLayout.accountDirectory(account))/\(hidden)")
  try opened.root.write(Data("keep".utf8), to: "\(AccountLayout.accountDirectory(account))/note.txt")
  try opened.root.write(Data("plan".utf8), to: "\(AccountLayout.accountDirectory(account))/plan.4.tmp")
  try opened.root.write(Data("o".utf8), to: "\(AccountLayout.accountDirectory(other))/\(otherHidden)")
  try FileManager.default.createDirectory(
    at: opened.url.appendingPathComponent("\(AccountLayout.accountDirectory(account))/\(directoryName)"),
    withIntermediateDirectories: true
  )
  let entry = UUID().uuidString.lowercased()
  try opened.root.write(Data("q".utf8), to: "\(AccountLayout.trashEntry(entry))/kept.txt")
  try opened.root.write(Data("loose".utf8), to: "\(AccountLayout.trashDirectory)/\(trashHidden)")
  try opened.root.write(Data("leave".utf8), to: "trash/keep.txt")
  try opened.root.write(Data("box".utf8), to: "\(AccountLayout.outboxDirectory(account: account))/\(outboxHidden)")
  try opened.root.write(Data("other-box".utf8), to: "\(AccountLayout.outboxDirectory(account: other))/\(otherOutboxHidden)")
  let pause = try scopedOutcome(opened.root, account, kind: "pause", profile: profile.rawValue, generation: 1, revision: "1")
  let installation = String(String(decoding: try opened.root.read(AccountLayout.generationFile(account)), as: UTF8.self).split(separator: " ").first ?? "")
  try opened.root.write(
    Data("{\"account\":\"acct\",\"installation\":\"\(installation)\",\"profile\":\"alpha\",\"revision\":\"1\",\"generation\":1,\"reason\":\"unauthorized\"}".utf8),
    to: pause
  )
  guard case .paused = try await opened.store.admitSync() else {
    Issue.record("a paused store admitted a sync")
    return
  }
  #expect(try opened.root.exists("\(AccountLayout.accountDirectory(account))/\(hidden)"))
  try opened.root.remove(pause)
  guard case .started = try await opened.store.admitSync() else {
    Issue.record("the attempt was not admitted")
    return
  }
  #expect(try opened.root.exists("\(AccountLayout.accountDirectory(account))/\(hidden)") == false)
  #expect(try opened.root.read("\(AccountLayout.accountDirectory(account))/note.txt") == Data("keep".utf8))
  #expect(try opened.root.read("\(AccountLayout.accountDirectory(account))/plan.4.tmp") == Data("plan".utf8))
  #expect(try opened.root.exists("\(AccountLayout.accountDirectory(account))/\(directoryName)"))
  #expect((try? opened.root.read("\(AccountLayout.accountDirectory(other))/\(otherHidden)")) == Data("o".utf8))
  #expect(try opened.root.read("\(AccountLayout.trashEntry(entry))/kept.txt") == Data("q".utf8))
  #expect(try opened.root.exists("\(AccountLayout.trashDirectory)/\(trashHidden)") == false)
  #expect(try opened.root.read("trash/keep.txt") == Data("leave".utf8))
  #expect(try opened.root.exists("\(AccountLayout.outboxDirectory(account: account))/\(outboxHidden)") == false)
  #expect(try opened.root.read("\(AccountLayout.outboxDirectory(account: other))/\(otherOutboxHidden)") == Data("other-box".utf8))
}

@Test("a sealed plan missing track serves the baseline and the same plan with track serves")
func sealedPlanMissingTrackServesTheBaseline() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  var bodies: [(String, Data)] = []
  for path in fixture.paths { bodies.append((path, try #require(fixture.artifacts[path]))) }
  let present = try PlanCodec.file(
    account: account.rawValue,
    profile: profile.rawValue,
    revision: "1",
    removals: [],
    floor: fixture.version.rawValue,
    payload: PlanCodec.payload(manifest: fixture.manifest, profile: fixture.profile, artifacts: bodies)
  )
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(present, to: AccountLayout.planFile(account))
  try sealPlanted(opened.root, account, present)
  let served = try #require(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token))
  #expect(served.plan.version == fixture.version)
  #expect(served.artifacts["track"] == knownTrack)
  var object = try #require(try JSONSerialization.jsonObject(with: fixture.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts.removeValue(forKey: "track")
  object["artifacts"] = artifacts
  let manifest = try JSONSerialization.data(withJSONObject: object)
  let missing = try PlanCodec.file(
    account: account.rawValue,
    profile: profile.rawValue,
    revision: "1",
    removals: [],
    floor: fixture.version.rawValue,
    payload: PlanCodec.payload(manifest: manifest, profile: fixture.profile, artifacts: bodies)
  )
  try opened.root.write(missing, to: AccountLayout.planFile(account))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await opened.store.diagnostic(for: account, activation: try await opened.store.activation().token) == nil)
  try sealPlanted(opened.root, account, missing)
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == fixture.version)
  let diagnostic = try #require(try await opened.store.diagnostic(for: account, activation: try await opened.store.activation().token))
  #expect(diagnostic.reason == "missing-field")
  #expect(diagnostic.profileID == profile)
  #expect(diagnostic.revision == "1")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  #expect(try await opened.store.diagnostic(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try opened.root.exists(AccountLayout.planFile(account)))
}

@Test("sign-out retries the trash directory barrier for the same destination")
func signOutRetriesTheTrashBarrier() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  opened.root.probe.set { event in
    if case .syncedDirectory(let path) = event, path == AccountLayout.trashDirectory { throw StoreFailure.io("fsync") }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)) == false)
  let synced = Mutex(false)
  opened.root.probe.set { event in
    if case .syncedDirectory(let path) = event, path == AccountLayout.trashDirectory {
      synced.withLock { $0 = true }
    }
  }
  let record = try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any]
  let cleanup = try #require(record?["cleanup"] as? [String: Any])
  let destination = AccountLayout.trashEntry(try #require(cleanup["trash"] as? String))
  let seen = Mutex<Set<String>>([])
  opened.root.probe.set { event in
    if case .syncedDirectory(let path) = event {
      seen.withLock { $0.insert(path) }
    }
  }
  try await opened.store.clearActiveSession()
  #expect(seen.withLock { $0.contains(AccountLayout.trashDirectory) })
  #expect(seen.withLock { $0.contains(AccountLayout.accounts) })
  #expect(try opened.root.exists(destination) == false)
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)) == false)
}

@Test("a sealed plan ignores an artifact for another profile")
func coldDecodeIgnoresAnotherProfile() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  var object = try #require(try JSONSerialization.jsonObject(with: fixture.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  let personal = Data("[]".utf8)
  let notes = Data("alpha-notes".utf8)
  artifacts["profiles"] = [
    "alpha": [
      "notes": [
        "bytes": notes.count,
        "path": "v/\(fixture.version.rawValue)/alpha-notes.json",
        "sha256": SHA256.hex(of: notes),
      ],
    ],
    "beta": [
      "passes": [
        "bytes": personal.count,
        "path": "v/\(fixture.version.rawValue)/personal.json",
        "sha256": SHA256.hex(of: personal),
      ],
    ],
  ]
  object["artifacts"] = artifacts
  let manifest = try JSONSerialization.data(withJSONObject: object)
  var bodies: [(String, Data)] = []
  for path in fixture.paths { bodies.append((path, try #require(fixture.artifacts[path]))) }
  bodies.append(("v/\(fixture.version.rawValue)/alpha-notes.json", notes))
  bodies.append(("v/\(fixture.version.rawValue)/personal.json", personal))
  let file = try PlanCodec.file(
    account: account.rawValue,
    profile: profile.rawValue,
    revision: "1",
    removals: [],
    floor: fixture.version.rawValue,
    payload: PlanCodec.payload(manifest: manifest, profile: fixture.profile, artifacts: bodies)
  )
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(file, to: AccountLayout.planFile(account))
  try sealPlanted(opened.root, account, file)
  let served = try #require(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token))
  #expect(served.plan.version == fixture.version)
  let servedManifest = try PlanManifestParser.parse(served.plan.manifestBytes)
  let sealedManifest = try PlanManifestParser.parse(manifest)
  let expectedRefs = sealedManifest.artifacts.filter { PlanManifestParser.profileOwner($0.key) != "beta" }
  #expect(servedManifest.artifacts == expectedRefs)
  #expect(Set(served.artifacts.keys) == Set(expectedRefs.map(\.key)))
  #expect(Set(served.plan.artifactSHA256.keys) == Set(expectedRefs.map(\.key)))
  for artifact in expectedRefs {
    let body = artifact.key == "profiles/alpha/notes" ? notes : fixture.artifacts[artifact.path]
    #expect(served.artifacts[artifact.key] == body)
    #expect(served.plan.artifactSHA256[artifact.key] == artifact.sha256)
  }
  #expect(served.artifacts["profiles/beta/passes"] == nil)
  #expect(servedManifest.artifacts.contains { $0.key == "profiles/beta/passes" } == false)
}

@Test("a removal leaves the sealed file in place")
func failedInvalidationLeavesTheVerifiedPlan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let activation = try await opened.store.activation().token
  let plan = opened.url.appendingPathComponent(AccountLayout.planFile(account))
  let before = try Data(contentsOf: plan)
  try await opened.store.setOwnProfiles([:], activation: activation)
  #expect(try Data(contentsOf: plan) == before)
  await #expect(throws: StoreFailure.io("activation")) {
    _ = try await opened.store.readPlan(for: account, activation: activation)
  }
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == nil)
}

@Test("a failed write does not block a later write")
func failedWriteDoesNotBlockALaterWrite() throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  opened.root.probe.set { event in
    if case .beforeDirectorySync(let path) = event, path.contains("/aa") { throw StoreFailure.io("fsync") }
  }
  #expect(throws: StoreFailure.self) {
    try opened.root.write(Data("a".utf8), to: "accounts/aa/note")
  }
  try opened.root.write(Data("b".utf8), to: "accounts/bb/note")
  #expect(try opened.root.read("accounts/bb/note") == Data("b".utf8))
}

@Test("a fresh store fsyncs the account directory after a post-rename directory-sync failure")
func freshStoreFsyncsAfterAPostRenameDirectorySyncFailure() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(older, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(newer, account: account, profile: profile)
  opened.root.probe.set { event in
    if case .beforeDirectorySync(let path) = event, path.hasSuffix("/plan.bin") { throw InstallInterruption() }
  }
  await #expect(throws: InstallInterruption.self) {
    _ = try await engine.sync(.timer)
  }
  let synced = Mutex(false)
  opened.root.probe.set { event in
    if case .syncedDirectory(let path) = event, path == AccountLayout.accountDirectory(account) {
      synced.withLock { $0 = true }
    }
  }
  #expect(try await engine.sync(.foreground) == .unchanged(newer.version, activation: try await opened.store.activation().token))
  #expect(synced.withLock { $0 })
}

@Test("a fresh store fsyncs the account directory on its own root after a directory-sync failure")
func freshStoreFsyncsOnItsOwnRoot() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(older, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(newer, account: account, profile: profile)
  opened.root.probe.set { event in
    if case .beforeDirectorySync(let path) = event, path.hasSuffix("/plan.bin") { throw InstallInterruption() }
  }
  await #expect(throws: InstallInterruption.self) {
    _ = try await engine.sync(.timer)
  }
  let fresh = PlanStore(root: opened.root, clock: opened.clock)
  try await fresh.setActiveSession(account: account, profile: profile, revision: "1")
  let freshEngine = SyncEngine(store: fresh, transport: transport)
  let synced = Mutex(false)
  opened.root.probe.set { event in
    if case .syncedDirectory(let path) = event, path == AccountLayout.accountDirectory(account) {
      synced.withLock { $0 = true }
    }
  }
  #expect(try await freshEngine.sync(.foreground) == .unchanged(newer.version, activation: try await fresh.activation().token))
  #expect(synced.withLock { $0 })
}

@Test("a revision update clears the pause and the backoff")
func revisionUpdateClearsPauseAndBackoff() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  guard case .started(let attempt, let token, _, _, _) = try await opened.store.admitSync() else {
    Issue.record("the attempt was not admitted")
    return
  }
  #expect(try await opened.store.pauseAttempt(attempt, token, account) == .applied)
  let backoff = try scopedOutcome(opened.root, account, kind: "backoff", profile: profile.rawValue, generation: 1, revision: "1")
  let held = String(String(decoding: try opened.root.read(AccountLayout.generationFile(account)), as: UTF8.self).split(separator: " ").first ?? "")
  try opened.root.write(Data("{\"account\":\"acct\",\"installation\":\"\(held)\",\"profile\":\"alpha\",\"revision\":\"1\",\"generation\":1,\"failureCount\":1,\"nextAttemptAt\":9999999999999}".utf8), to: backoff)
  let activation = try await opened.store.activation().token
  try await opened.store.setOwnProfiles([profile: "2"], activation: activation)
  let pause = try scopedOutcome(opened.root, account, kind: "pause", profile: profile.rawValue, generation: 1, revision: "1")
  #expect(try opened.root.exists(pause) == false)
  #expect(try opened.root.exists(backoff) == false)
  let bumped = try await opened.store.activation().token
  #expect(bumped != activation)
  #expect(try await engine.sync(.timer) == .installed(fixture.version, activation: bumped))
  #expect(try await opened.store.versionFloor(for: account, activation: bumped) == fixture.version)
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  await transport.prepare(newer, account: account, profile: profile)
  #expect(try await engine.sync(.foreground) == .installed(newer.version, activation: bumped))
}

@Test("the writer temp name is the hidden canonical UUID temp")
func reopenRemovesTheHiddenUUIDTemp() throws {
  let name = AccountLayout.hiddenTemp()
  #expect(AccountLayout.isHiddenTemp(name))
  #expect(AccountLayout.isHiddenTemp(".\(UUID().uuidString.lowercased()).tmp") == false)
  #expect(AccountLayout.isHiddenTemp("plan.1.tmp") == false)
  #expect(AccountLayout.isHiddenTemp(".１２３４５６７８-1234-1234-1234-123456789012.tmp") == false)
}

@Test("a token from one store is rejected by another store")
func activationTokenIsBoundToTheIssuingStore() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let other = try requireAccount("other")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let issued = try await opened.store.activation().token
  let replacement = PlanStore(root: opened.root, clock: opened.clock)
  try await replacement.setActiveSession(account: other, profile: profile, revision: "1")
  await #expect(throws: StoreFailure.io("activation")) {
    _ = try await replacement.readPlan(for: other, activation: issued)
  }
  await #expect(throws: StoreFailure.io("activation")) {
    _ = try await replacement.readPlan(for: account, activation: issued)
  }
  #expect(try await opened.store.readPlan(for: account, activation: issued) == nil)
}

@Test("an admitted store keeps its live temp when another store sweeps")
func liveTempSurvivesAnotherStoresSweep() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  guard case .started(let attempt, _, _, _, _) = try await opened.store.admitSync() else {
    Issue.record("the attempt was not admitted")
    return
  }
  let path = try #require(await opened.store.stagingPath(attempt))
  try opened.root.write(Data("live".utf8), to: path)
  let other = PlanStore(root: opened.root, clock: opened.clock)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  guard case .started = try await other.admitSync() else {
    Issue.record("the second attempt was not admitted")
    return
  }
  #expect(try opened.root.read(path) == Data("live".utf8))
}

@Test("admission uses the sealed floor when the payload version is lower")
func sealedFloorRejectsAPayloadThatLooksNewer() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let low = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let bodies = low.paths.map { path in (path, low.artifacts[path]!) }
  let file = try PlanCodec.file(
    account: account.rawValue,
    profile: profile.rawValue,
    revision: "1",
    removals: [],
    floor: "20261203T120100Z",
    payload: PlanCodec.payload(manifest: low.manifest, profile: low.profile, artifacts: bodies)
  )
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(file, to: AccountLayout.planFile(account))
  try sealPlanted(opened.root, account, file)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token)?.rawValue == "20261203T120100Z")
  let between = try publishedPlan(version: "20261203T120030Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(between, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  #expect(try await engine.sync(.foreground) == .rejected(reason: "invalid-plan", updateNeeded: true, activation: try await opened.store.activation().token))
  let above = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["pier"]))
  await transport.prepare(above, account: account, profile: profile)
  #expect(try await engine.sync(.timer) == .installed(above.version, activation: try await opened.store.activation().token))
}

@Test("an unreadable plan file serves the baseline")
func accessDeniedPlanServesTheBaseline() async throws {
  let opened = try OpenedStore.make()
  let account = try requireAccount("acct")
  let planFile = opened.url.appendingPathComponent(AccountLayout.planFile(account))
  defer {
    try? FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: planFile.path)
    opened.close()
  }
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let token = try await opened.store.activation().token
  try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: planFile.path)
  #expect(try await opened.store.readPlan(for: account, activation: token) == nil)
  #expect(try await opened.store.versionFloor(for: account, activation: token) == nil)
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  await transport.prepare(newer, account: account, profile: profile)
  #expect(try await engine.sync(.timer) == .rejected(reason: "invalid-plan", updateNeeded: true, activation: token))
}

@Test("selecting an older revision after an activation advance serves the baseline")
func olderRevisionAfterActivationStaysFenced() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let other = try requireAccount("other")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  try await opened.store.setActiveSession(account: other, profile: profile, revision: "1")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try opened.root.exists(AccountLayout.planFile(account)))
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token) == nil)
  #expect(try await reopened.versionFloor(for: account, activation: try await reopened.activation().token) == nil)
  try opened.root.write(Data("nope".utf8), to: AccountLayout.authorizationRecord(account))
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token) == nil)
}

@Test("a suspended store cannot replace a revision another store already installed")
func suspendedStoreCannotUndoARevisionChange() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  let otherTransport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  await otherTransport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  let other = PlanStore(root: opened.root, clock: opened.clock)
  let otherEngine = SyncEngine(store: other, transport: otherTransport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.armManifestHold()
  let suspended = Task { try await engine.sync(.timer) }
  while await !transport.isManifestHeld() { await Task.yield() }
  try await other.setActiveSession(account: account, profile: profile, revision: "2")
  #expect(try await otherEngine.sync(.foreground) == .installed(fixture.version, activation: try await other.activation().token))
  await transport.releaseManifest()
  let outcome = try await suspended.value
  #expect(outcome == .discardedStaleActivation(activation: try await opened.store.activation().token))
  #expect(try await other.readPlan(for: account, activation: try await other.activation().token)?.plan.version == fixture.version)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await other.readPlan(for: account, activation: try await other.activation().token) == nil)
}

@Test("a sealed version and floor that disagree are invalid in both directions")
func sealedFloorDisagreementIsInvalidBothWays() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let low = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let high = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["reef"]))
  let between = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let above = try publishedPlan(version: "20261203T120300Z", profile: profileBody(["pier"]))
  func seal(_ plan: PublishedFixture, floor: String) throws -> Data {
    var bodies: [(String, Data)] = []
    for path in plan.paths { bodies.append((path, try #require(plan.artifacts[path]))) }
    return try PlanCodec.file(
      account: account.rawValue, profile: profile.rawValue, revision: "1", removals: [], floor: floor,
      payload: PlanCodec.payload(manifest: plan.manifest, profile: plan.profile, artifacts: bodies)
    )
  }
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let highFile = try seal(high, floor: low.version.rawValue)
  try opened.root.write(highFile, to: AccountLayout.planFile(account))
  try sealPlanted(opened.root, account, highFile)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == high.version)
  await transport.prepare(between, account: account, profile: profile)
  #expect(try await engine.sync(.foreground) == .rejected(reason: "invalid-plan", updateNeeded: true, activation: try await opened.store.activation().token))
  await transport.prepare(above, account: account, profile: profile)
  #expect(try await engine.sync(.timer) == .installed(above.version, activation: try await opened.store.activation().token))
  let lowFile = try seal(low, floor: high.version.rawValue)
  try opened.root.write(lowFile, to: AccountLayout.planFile(account))
  try sealPlanted(opened.root, account, lowFile)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == high.version)
  await transport.prepare(between, account: account, profile: profile)
  #expect(try await engine.sync(.foreground) == .rejected(reason: "invalid-plan", updateNeeded: true, activation: try await opened.store.activation().token))
}

@Test("a readable floor survives a broken payload and a foreign account floor is ignored")
func payloadFailureKeepsThisAccountsFloor() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let broken = try PlanCodec.file(
    account: account.rawValue, profile: profile.rawValue, revision: "1", removals: [], floor: fixture.version.rawValue,
    payload: Data([0, 0, 0, 8])
  )
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(broken, to: AccountLayout.planFile(account))
  try sealPlanted(opened.root, account, broken)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == fixture.version)
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(newer, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  #expect(try await engine.sync(.foreground) == .installed(newer.version, activation: try await opened.store.activation().token))
  let foreign = try PlanCodec.file(
    account: "other", profile: profile.rawValue, revision: "1", removals: [], floor: "20261203T120300Z",
    payload: PlanCodec.payload(manifest: fixture.manifest, profile: fixture.profile, artifacts: [])
  )
  try opened.root.write(foreign, to: AccountLayout.planFile(account))
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == nil)
}

@Test("a failed sign-out journal revokes the token and keeps the account directory")
func signOutJournalFailureKeepsTheSession() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("plan".utf8), to: AccountLayout.planFile(account))
  opened.root.probe.set { event in
    if case .bytes(let path) = event, path == AccountLayout.authorizationRecord(account) { throw StoreFailure.io("fsync") }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  #expect(try await opened.store.activation().accountID == nil)
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)))
  opened.root.probe.set(nil)
  try await opened.store.clearActiveSession()
  #expect(try await opened.store.activation().accountID == nil)
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)) == false)
}

@Test("a cached sign-out does not trash a directory published after it")
func cachedSignOutDoesNotTrashANewDirectory() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  opened.root.probe.set { event in
    if case .syncedDirectory(let path) = event, path == AccountLayout.trashDirectory { throw StoreFailure.io("fsync") }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  opened.root.probe.set(nil)
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  var cleanup = try #require(record["cleanup"] as? [String: Any])
  let destination = AccountLayout.trashEntry(try #require(cleanup["trash"] as? String))
  cleanup["phase"] = "pending"
  record["cleanup"] = cleanup
  try opened.root.write(try JSONSerialization.data(withJSONObject: record), to: AccountLayout.authorizationRecord(account))
  let preserved = try Data(contentsOf: opened.url.appendingPathComponent(destination).appendingPathComponent("plan.bin"))
  try opened.root.write(preserved, to: AccountLayout.planFile(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  #expect(try opened.root.read(AccountLayout.planFile(account)) == preserved)
  let pending = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  #expect(pending["cleanup"] != nil)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  await #expect(throws: StoreFailure.self) {
    try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token) == nil)
}

@Test("a sweep during the writer temp cannot remove that temp")
func sweepDuringTheWriteKeepsTheWriterTemp() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(first, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  let path = Mutex<String?>(nil)
  let entered = DispatchSemaphore(value: 0)
  let release = DispatchSemaphore(value: 0)
  opened.root.probe.set { event in
    if case .bytes(let name) = event, AccountLayout.isHiddenTemp(String(name.split(separator: "/").last ?? "")) {
      let firstTemp = path.withLock { value in
        guard value == nil else { return false }
        value = name
        return true
      }
      guard firstTemp else { return }
      entered.signal()
      if release.wait(timeout: .now() + 30) == .timedOut {
        Issue.record("timed out holding the writer temp during the sweep")
      }
    }
  }
  let other = PlanStore(root: opened.root, clock: opened.clock)
  let observer = DiskProbeExecutor()
  let (writing, writer) = try await Task(executorPreference: observer) {
    defer { release.signal() }
    let writer = Task(executorPreference: DiskProbeExecutor()) { try await engine.sync(.timer) }
    try #require(await observer.waitForWriter(entered))
    let writing = try #require(path.withLock { $0 })
    try await other.setActiveSession(account: account, profile: profile, revision: "1")
    guard case .started(let attempt, _, _, _, _) = try await other.admitSync() else {
      Issue.record("concurrent sweep was never admitted")
      return (writing, writer)
    }
    #expect(try opened.root.exists(writing))
    await other.discardAttempt(account: account, attempt: attempt)
    return (writing, writer)
  }.value
  let stopped = try? await writer.value
  #expect(stopped == .rejected(reason: "stale-revision", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(try !opened.root.exists(writing))
  #expect(try await engine.sync(.timer) == .noActiveSession)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await other.readPlan(for: account, activation: try await other.activation().token)?.plan.version == first.version)
}

@Test("a cold account records the revision before another store can publish an older one")
func coldAccountKeepsTheNewerRevision() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.armManifestHold()
  let suspended = Task { try await engine.sync(.timer) }
  while await !transport.isManifestHeld() { await Task.yield() }
  let other = PlanStore(root: opened.root, clock: opened.clock)
  try await other.setActiveSession(account: account, profile: profile, revision: "2")
  await transport.releaseManifest()
  let token = try await opened.store.activation().token
  #expect(try await suspended.value == .discardedStaleActivation(activation: token))
  #expect(try opened.root.exists(AccountLayout.planFile(account)) == false)
}

@Test("a pending revision is not replaced by an older commit or an older reselection")
func pendingRevisionSurvivesAnOlderCommit() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  await transport.armManifestHold()
  let suspended = Task { try await engine.sync(.timer) }
  while await !transport.isManifestHeld() { await Task.yield() }
  let other = PlanStore(root: opened.root, clock: opened.clock)
  try await other.setActiveSession(account: account, profile: profile, revision: "3")
  await transport.releaseManifest()
  let token = try await opened.store.activation().token
  #expect(try await suspended.value == .discardedStaleActivation(activation: token))
  try await other.setActiveSession(account: account, profile: profile, revision: "2")
  let record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  let profiles = try #require(record["profiles"] as? [String: Any])
  let entry = try #require(profiles[profile.rawValue] as? [String: Any])
  #expect(entry["revision"] as? String == "3")
  #expect(try await other.readPlan(for: account, activation: try await other.activation().token) == nil)
}

@Test("a grant update removes every profile missing from the validated set")
func grantUpdateRemovesTheInstalledProfile() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: alpha)
  let engine = SyncEngine(store: opened.store, transport: transport)
  let stale = PlanStore(root: opened.root, clock: opened.clock)
  try await stale.setActiveSession(account: account, profile: alpha, revision: "1")
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "2")
  _ = try await engine.sync(.foreground)
  try await opened.store.setOwnProfiles([alpha: "2", beta: "1"], activation: try await opened.store.activation().token)
  await #expect(throws: StoreFailure.self) {
    try await stale.setOwnProfiles([alpha: "1"], activation: try await stale.activation().token)
  }
  let granted = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  let grantedProfiles = try #require(granted["profiles"] as? [String: Any])
  let betaEntry = try #require(grantedProfiles[beta.rawValue] as? [String: Any])
  #expect(betaEntry["removed"] as? Bool == false)
  try await opened.store.setOwnProfiles([beta: "1"], activation: try await opened.store.activation().token)
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "2")
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  let record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  let profiles = try #require(record["profiles"] as? [String: Any])
  let entry = try #require(profiles[alpha.rawValue] as? [String: Any])
  #expect(entry["revision"] as? String == "2")
  #expect(entry["removed"] as? Bool == true)
}

@Test("an unreadable authorization record stays in place and a paused read sees a removal")
func unreadableRecordAndPausedRead() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let token = try await opened.store.activation().token
  #expect(try await opened.store.readPlan(for: account, activation: token)?.plan.version == fixture.version)
  try opened.root.write(Data("{\"generation\":1,\"profiles\":{\"alpha\":1}}".utf8), to: AccountLayout.authorizationRecord(account))
  #expect(try await opened.store.readPlan(for: account, activation: token) == nil)
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setOwnProfiles([profile: "2"], activation: token)
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == Data("{\"generation\":1,\"profiles\":{\"alpha\":1}}".utf8))
  _ = try opened.root.read(AccountLayout.authorizationRecord(account))
  let high = String(decoding: try opened.root.read(AccountLayout.authorizationHigh(account)), as: UTF8.self)
  let transition = Int(high.split { $0 == " " || $0.isNewline }.last ?? "1") ?? 1
  let installation = String(
    String(decoding: try opened.root.read(AccountLayout.generationFile(account)), as: UTF8.self).split(separator: " ").first ?? ""
  )
  let good = try JSONSerialization.data(withJSONObject: [
    "generation": 1,
    "transition": transition,
    "installation": installation,
    "seal": SHA256.hex(of: try opened.root.read(AccountLayout.planFile(account))),
    "profiles": ["alpha": ["removed": false, "revision": "1"]],
  ], options: [.sortedKeys])
  try opened.root.write(good, to: AccountLayout.authorizationRecord(account))
  #expect(try await opened.store.readPlan(for: account, activation: token)?.plan.version == fixture.version)
  let entered = Mutex(false)
  let release = Mutex(false)
  opened.root.probe.set { event in
    if case .beforeRead(let path) = event, path == AccountLayout.planFile(account) {
      entered.withLock { $0 = true }
      while !release.withLock({ $0 }) { Thread.sleep(forTimeInterval: 0.01) }
    }
  }
  let reading = Task(executorPreference: DiskProbeExecutor()) { try await opened.store.readPlan(for: account, activation: token) }
  while !entered.withLock({ $0 }) { await Task.yield() }
  let other = PlanStore(root: opened.root, clock: opened.clock)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  try await other.setOwnProfiles([:], activation: try await other.activation().token)
  release.withLock { $0 = true }
  #expect(try await reading.value == nil)
}

@Test("a trailing byte after a verified floor stays invalid until a newer install")
func trailingByteKeepsTheVerifiedFloor() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let file = try PlanCodec.file(
    account: account.rawValue, profile: profile.rawValue, revision: "1", removals: [], floor: fixture.version.rawValue,
    payload: PlanCodec.payload(manifest: fixture.manifest, profile: fixture.profile, artifacts: fixture.paths.map { ($0, fixture.artifacts[$0] ?? Data()) })
  )
  var body = file.subdata(in: 36..<file.count)
  body.append(0x01)
  let magic = Data("OPD1".utf8)
  var resealed = magic
  resealed.append(contentsOf: SHA256.digest(magic + body))
  resealed.append(body)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(resealed, to: AccountLayout.planFile(account))
  try sealPlanted(opened.root, account, resealed)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == fixture.version)
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(newer, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  #expect(try await engine.sync(.foreground) == .installed(newer.version, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == newer.version)
}

@Test("a transient authorization read does not stick as a removal")
func transientAuthorizationReadDoesNotStick() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let token = try await opened.store.activation().token
  let tripped = Mutex(false)
  opened.root.probe.set { event in
    if case .beforeRead(let path) = event, path == AccountLayout.authorizationRecord(account), !tripped.withLock({ $0 }) {
      tripped.withLock { $0 = true }
      throw StoreFailure.io("access")
    }
  }
  #expect(try await opened.store.readPlan(for: account, activation: token) == nil)
  opened.root.probe.set(nil)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == fixture.version)
  #expect(try await engine.sync(.foreground) == .unchanged(fixture.version, activation: try await opened.store.activation().token))
}

@Test("a diagnostic .bytes write holds the authorization lock until the witness returns")
func diagnosticWriteHoldsTheAuthorizationLock() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  var bad = knownTrack
  bad[0] ^= 0xff
  var artifacts = fixture.artifacts
  artifacts["v/\(fixture.version.rawValue)/track.json"] = bad
  await transport.prepare(
    PublishedFixture(version: fixture.version, manifest: fixture.manifest, artifacts: artifacts, paths: fixture.paths, profile: fixture.profile),
    account: account,
    profile: profile
  )
  let busy = Mutex(false)
  opened.root.probe.set { event in
    if case .bytes(let path) = event, path.contains("/\(AccountLayout.pathToken("diagnostic"))."), !busy.withLock({ $0 }) {
      busy.withLock { $0 = opened.root.lockIsBusy("authorization") }
    }
  }
  let syncing = Task { try await engine.sync(.timer) }
  #expect(try await syncing.value == .rejected(reason: "hash-mismatch", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(busy.withLock { $0 })
}

@Test("a failed trash deletion keeps the journal destination for the retry")
func failedDeletionKeepsTheTrashDestination() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("plan".utf8), to: AccountLayout.planFile(account))
  opened.root.probe.set { event in
    if case .beforeRemove(let path) = event, path.hasPrefix(AccountLayout.trashDirectory) { throw StoreFailure.io("unlink") }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  let record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  let cleanup = try #require(record["cleanup"] as? [String: Any])
  let destination = AccountLayout.trashEntry(try #require(cleanup["trash"] as? String))
  #expect(try opened.root.exists(destination))
  opened.root.probe.set(nil)
  try await opened.store.clearActiveSession()
  #expect(try opened.root.exists(destination) == false)
  let after = try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any]
  #expect(after?["cleanup"] == nil)
}

@Test("one account's sign-out does not finish another account's cleanup")
func signOutDoesNotFinishAnotherAccount() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let otherAccount = try requireAccount("other")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("plan".utf8), to: AccountLayout.planFile(account))
  opened.root.probe.set { event in
    if case .beforeRename(let path) = event, path.hasPrefix(AccountLayout.trashDirectory) { throw StoreFailure.io("rename") }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  let kept = try opened.root.read(AccountLayout.authorizationRecord(account))
  let other = PlanStore(root: opened.root, clock: opened.clock)
  try await other.setActiveSession(account: otherAccount, profile: profile, revision: "1")
  try opened.root.write(Data("plan".utf8), to: AccountLayout.planFile(otherAccount))
  opened.root.probe.set(nil)
  try await other.clearActiveSession()
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)))
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == kept)
  #expect(try opened.root.exists(AccountLayout.accountDirectory(otherAccount)) == false)
}

@Test("a sync admitted before sign-out cannot publish after it")
func admittedSyncCannotPublishAfterSignOut() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let next = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(next, account: account, profile: profile)
  await transport.armManifestHold()
  let suspended = Task { try await engine.sync(.timer) }
  while await !transport.isManifestHeld() { await Task.yield() }
  let other = PlanStore(root: opened.root, clock: opened.clock)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  try await other.clearActiveSession()
  await transport.releaseManifest()
  let token = try await opened.store.activation().token
  #expect(try await suspended.value == .discardedStaleActivation(activation: token))
  #expect(try await opened.store.readPlan(for: account, activation: token) == nil)
  #expect(try opened.root.exists(AccountLayout.planFile(account)) == false)
}

@Test("byte-identical recovery clears a baseline when the diagnostic cannot be removed")
func recoveryClearsBaselineWhenDiagnosticStays() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  var object = try #require(try JSONSerialization.jsonObject(with: current.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts.removeValue(forKey: "track")
  object["artifacts"] = artifacts
  let missing = try JSONSerialization.data(withJSONObject: object)
  let transport = FixtureTransport()
  await transport.prepare(current, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(
    PublishedFixture(version: current.version, manifest: missing, artifacts: current.artifacts, paths: current.paths, profile: current.profile),
    account: account,
    profile: profile
  )
  _ = try await engine.sync(.foreground)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  await transport.prepare(current, account: account, profile: profile)
  opened.clock.advance(by: 120)
  opened.root.probe.set { event in
    if case .beforeRemove(let path) = event, path.contains("/\(AccountLayout.pathToken("diagnostic")).") { throw StoreFailure.io("unlink") }
  }
  #expect(try await engine.sync(.foreground) == .unchanged(current.version, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == current.version)
  #expect(try opened.root.exists(try scopedOutcome(opened.root, account, kind: "diagnostic", profile: profile.rawValue, generation: 1, revision: "1")))
}

@Test("an old grant update cannot adopt a generation opened after sign-out")
func oldGrantCannotReviveASignedOutActivation() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let token = try await opened.store.activation().token
  let other = PlanStore(root: opened.root, clock: opened.clock)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  try await other.clearActiveSession()
  let again = FixtureTransport()
  await again.prepare(fixture, account: account, profile: profile)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await SyncEngine(store: other, transport: again).sync(.foreground)
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setOwnProfiles([profile: "1"], activation: token)
  }
  let current = try await opened.store.activation().token
  #expect(token == current)
  #expect(try await other.readPlan(for: account, activation: try await other.activation().token)?.plan.version == fixture.version)
}

@Test("sign-out does not succeed while a generation close cannot be recorded")
func signOutRequiresADurableGenerationClose() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let preserved = try opened.root.read(AccountLayout.authorizationRecord(account))
  try opened.root.write(Data("nope".utf8), to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  #expect(try await opened.store.activation().accountID == nil)
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)))
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == Data("nope".utf8))
  try opened.root.write(preserved, to: AccountLayout.authorizationRecord(account))
  try await opened.store.clearActiveSession()
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)) == false)
}

@Test("a failed sign-out leaves the generation open and a stale retry leaves the new install")
func failedSignOutLeavesTheGenerationOpen() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  opened.root.probe.set { event in
    if case .bytes(let path) = event, path == AccountLayout.authorizationRecord(account) { throw StoreFailure.io("fsync") }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  opened.root.probe.set(nil)
  #expect(try opened.root.exists(AccountLayout.cleanupReceipt(account)))
  let reader = PlanStore(root: opened.root, clock: opened.clock)
  await #expect(throws: StoreFailure.self) {
    try await reader.setOwnProfiles([profile: "1"], activation: try await opened.store.activation().token)
  }
  opened.root.probe.set { event in
    if event == .bytes(AccountLayout.authorizationRecord(account)) { throw StoreFailure.io("fsync") }
  }
  await #expect(throws: StoreFailure.self) {
    try await reader.setActiveSession(account: account, profile: profile, revision: "1")
  }
  opened.root.probe.set(nil)
  #expect(try opened.root.exists(AccountLayout.cleanupReceipt(account)))
  let restarted = try await reader.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(restarted.accountID == account)
  #expect(try await reader.activation().accountID == account)
  #expect(try opened.root.exists(AccountLayout.cleanupReceipt(account)) == false)
  #expect(try await reader.readPlan(for: account, activation: try await reader.activation().token) == nil)
  #expect(try await SyncEngine(store: reader, transport: transport).sync(.foreground) == .installed(fixture.version, activation: restarted.token))
  #expect(try await reader.readPlan(for: account, activation: restarted.token)?.plan.version == fixture.version)
  opened.root.probe.set { event in
    if case .beforeRename(let path) = event, path.hasPrefix(AccountLayout.trashDirectory) { throw StoreFailure.io("rename") }
  }
  await #expect(throws: StoreFailure.self) {
    try await reader.clearActiveSession()
  }
  opened.root.probe.set(nil)
  let replacement = PlanStore(root: opened.root, clock: opened.clock)
  try await replacement.setActiveSession(account: account, profile: profile, revision: "1")
  let replaced = FixtureTransport()
  await replaced.prepare(fixture, account: account, profile: profile)
  _ = try await SyncEngine(store: replacement, transport: replaced).sync(.foreground)
  let staleClear = try await reader.clearActiveSession()
  #expect(staleClear.accountID == nil)
  #expect(try await replacement.readPlan(for: account, activation: try await replacement.activation().token)?.plan.version == fixture.version)
}

@Test("a cleanup record cannot name another account's directory")
func cleanupCannotTargetAnotherAccount() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let otherAccount = try requireAccount("other")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("plan".utf8), to: AccountLayout.planFile(account))
  try opened.root.write(Data("other".utf8), to: AccountLayout.planFile(otherAccount))
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["cleanup"] = [
    "installation": try #require(record["installation"] as? String),
    "account": account.rawValue,
    "trash": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    "marker": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    "phase": "nope",
    "closedGeneration": 1,
    "source": AccountLayout.accountDirectory(otherAccount),
  ]
  try opened.root.write(try JSONSerialization.data(withJSONObject: record), to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  #expect(try opened.root.exists(AccountLayout.accountDirectory(otherAccount)))
  #expect(try opened.root.exists(AccountLayout.planFile(otherAccount)))
}

@Test("a deleted authorization record is not reborn as generation 1")
func deletedAuthorizationRecordFailsClosed() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let preserved = try opened.root.read(AccountLayout.authorizationRecord(account))
  try opened.root.unlinkRegularFile(AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  }
  #expect(try opened.root.exists(AccountLayout.authorizationRecord(account)) == false)
  let water = String(decoding: try opened.root.read(AccountLayout.authorizationLock(account)), as: UTF8.self)
  #expect(water.contains("1"))
  try opened.root.write(preserved, to: AccountLayout.authorizationRecord(account))
  let tripped = Mutex(false)
  opened.root.probe.set { event in
    if case .beforeRead(let path) = event, path == AccountLayout.authorizationRecord(account), !tripped.withLock({ $0 }) {
      tripped.withLock { $0 = true }
      throw StoreFailure.io("missing")
    }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  }
  opened.root.probe.set(nil)
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == preserved)
}

@Test("malformed authorization is preserved until a verified recovery")
func malformedAuthorizationNeedsVerifiedRecovery() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let wrong = Data("{\"generation\":1,\"profiles\":{\"alpha\":{\"revision\":\"1\",\"removed\":false,\"baseline\":1,\"baselineRevision\":1}}}".utf8)
  try opened.root.write(wrong, to: AccountLayout.authorizationRecord(account))
  let token = try await opened.store.activation().token
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setOwnProfiles([profile: "1"], activation: token)
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == wrong)
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == wrong)
  #expect(try await opened.store.readPlan(for: account, activation: token) == nil)
  let fractional = Data("{\"generation\":1.0,\"profiles\":{\"alpha\":{\"revision\":\"1\",\"removed\":false}}}".utf8)
  try opened.root.write(fractional, to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == fractional)
  let nested = Data("{\"transition\":1,\"profiles\":{\"alpha\":{\"revision\":\"1\",\"removed\":false,\"generation\":1}},\"generation\":1.0}".utf8)
  try opened.root.write(nested, to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == nested)
  _ = try await opened.store.recoverActiveSession(account: account, profile: profile, revision: "1", verified: [profile: "1"], bindSeal: false)
  let recovered = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  #expect(recovered["generation"] as? Int == 2)
  try opened.root.write(nested, to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  _ = try await opened.store.recoverActiveSession(account: account, profile: profile, revision: "1", verified: [profile: "1"], bindSeal: false)
  let again = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  #expect(again["generation"] as? Int == 3)
}

@Test("a missing-field baseline write and its retirement must succeed")
func baselineTransitionsMustSucceed() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  var object = try #require(try JSONSerialization.jsonObject(with: current.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts.removeValue(forKey: "track")
  object["artifacts"] = artifacts
  let missing = try JSONSerialization.data(withJSONObject: object)
  let transport = FixtureTransport()
  await transport.prepare(current, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(
    PublishedFixture(version: current.version, manifest: missing, artifacts: current.artifacts, paths: current.paths, profile: current.profile),
    account: account,
    profile: profile
  )
  opened.root.probe.set { event in
    if case .bytes(let path) = event, path == AccountLayout.authorizationRecord(account) { throw StoreFailure.io("fsync") }
  }
  await #expect(throws: StoreFailure.self) {
    _ = try await engine.sync(.foreground)
  }
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == current.version)
  opened.root.probe.set(nil)
  _ = try await engine.sync(.foreground)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  await transport.prepare(current, account: account, profile: profile)
  opened.clock.advance(by: 120)
  opened.root.probe.set { event in
    if case .bytes(let path) = event, path == AccountLayout.authorizationRecord(account) { throw StoreFailure.io("fsync") }
  }
  await #expect(throws: StoreFailure.self) {
    _ = try await engine.sync(.foreground)
  }
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
}

@Test("a stale sync failure does not pause or hide a fresh installation")
func staleFailureDoesNotDisableTheFreshInstall() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.armManifestHold()
  let suspended = Task { try await engine.sync(.timer) }
  while await !transport.isManifestHeld() { await Task.yield() }
  let other = PlanStore(root: opened.root, clock: opened.clock)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  try await other.clearActiveSession()
  let freshTransport = FixtureTransport()
  await freshTransport.prepare(fixture, account: account, profile: profile)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await SyncEngine(store: other, transport: freshTransport).sync(.foreground)
  await transport.failManifest(.unauthorized)
  await transport.releaseManifest()
  _ = try await suspended.value
  #expect(try opened.root.exists(AccountLayout.pause(account)) == false)
  #expect(try await other.readPlan(for: account, activation: try await other.activation().token)?.plan.version == fixture.version)
  #expect(try await other.admitSync() != .paused(try await other.activation().token))
}

@Test("revision order is the canonical integer order")
func revisionOrderUsesCanonicalIntegers() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "01")
  }
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "10")
  let record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  let profiles = try #require(record["profiles"] as? [String: Any])
  let entry = try #require(profiles[profile.rawValue] as? [String: Any])
  #expect(entry["revision"] as? String == "10")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  let kept = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  let keptProfiles = try #require(kept["profiles"] as? [String: Any])
  let keptEntry = try #require(keptProfiles[profile.rawValue] as? [String: Any])
  #expect(keptEntry["revision"] as? String == "10")
}

@Test("a staged seal cannot replace a higher floor committed under the same revision")
func stagedSealCannotRollBackTheFloor() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let third = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["pier"]))
  let transport = FixtureTransport()
  await transport.prepare(first, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  let entered = Mutex(false)
  let release = Mutex(false)
  opened.root.probe.set { event in
    if case .bytes(let path) = event, AccountLayout.isHiddenTemp(String(path.split(separator: "/").last ?? "")), !entered.withLock({ $0 }) {
      entered.withLock { $0 = true }
      var spins = 0
      while !release.withLock({ $0 }), spins < 200_000 { spins += 1 }
    }
  }
  let suspended = Task(executorPreference: DiskProbeExecutor()) { try await engine.sync(.timer) }
  while !entered.withLock({ $0 }) { await Task.yield() }
  let other = PlanStore(root: opened.root, clock: opened.clock)
  let otherTransport = FixtureTransport()
  await otherTransport.prepare(third, account: account, profile: profile)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await SyncEngine(store: other, transport: otherTransport).sync(.foreground) == .installed(third.version, activation: try await other.activation().token))
  release.withLock { $0 = true }
  _ = try await suspended.value
  #expect(try await other.readPlan(for: account, activation: try await other.activation().token)?.plan.version == third.version)
}

@Test("a publisher cannot recreate the account directory after sign-out")
func publisherCannotRecreateASignedOutDirectory() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(first, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  let third = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["pier"]))
  let entered = DispatchSemaphore(value: 0)
  let release = DispatchSemaphore(value: 0)
  let once = Mutex(false)
  opened.root.probe.set { event in
    if case .beforeRead(let path) = event, AccountLayout.isHiddenTemp(String(path.split(separator: "/").last ?? "")), !once.withLock({ $0 }) {
      once.withLock { $0 = true }
      entered.signal()
      release.wait()
    }
  }
  let suspended = Task(executorPreference: DiskProbeExecutor()) { try await engine.sync(.timer) }
  await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
    DispatchQueue.global().async {
      entered.wait()
      continuation.resume()
    }
  }
  let other = PlanStore(root: opened.root, clock: opened.clock)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  try await other.clearActiveSession()
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  let otherTransport = FixtureTransport()
  await otherTransport.prepare(third, account: account, profile: profile)
  #expect(try await SyncEngine(store: other, transport: otherTransport).sync(.foreground) == .installed(third.version, activation: try await other.activation().token))
  release.signal()
  _ = try? await suspended.value
  #expect(try await other.readPlan(for: account, activation: try await other.activation().token)?.plan.version == third.version)
  let names = try opened.root.children(AccountLayout.accountDirectory(account))
  #expect(names.contains { AccountLayout.isHiddenTemp($0) } == false)
}

@Test("a read cannot release a seal that was never eligible")
func readCannotReleaseAnIneligibleSeal() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(first, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  var object = try #require(try JSONSerialization.jsonObject(with: first.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts.removeValue(forKey: "track")
  object["artifacts"] = artifacts
  await transport.prepare(
    PublishedFixture(version: first.version, manifest: try JSONSerialization.data(withJSONObject: object), artifacts: first.artifacts, paths: first.paths, profile: first.profile),
    account: account,
    profile: profile
  )
  _ = try await engine.sync(.foreground)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  let other = PlanStore(root: opened.root, clock: opened.clock)
  let otherTransport = FixtureTransport()
  await otherTransport.prepare(second, account: account, profile: profile)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  opened.clock.advance(by: 120)
  #expect(try await SyncEngine(store: other, transport: otherTransport).sync(.foreground) == .installed(second.version, activation: try await other.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await other.readPlan(for: account, activation: try await other.activation().token)?.plan.version == second.version)
}

@Test("an empty watermark cannot reopen generation 1 beside a retained plan")
func emptyWatermarkCannotReopenGenerationOne() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  try opened.root.unlinkRegularFile(AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.exists(AccountLayout.authorizationRecord(account)) == false)
  let older = Data("{\"generation\":1,\"profiles\":{\"alpha\":{\"revision\":\"1\",\"removed\":false}}}".utf8)
  try opened.root.write(older, to: AccountLayout.authorizationRecord(account))
  try opened.root.writeNoTruncate(Data((String(repeating: "0", count: 19) + "5\n").utf8), to: AccountLayout.authorizationLock(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  }
  let record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  #expect(record["generation"] as? Int == 1)
}

@Test("cleanup deletes only the trash entry derived for this account and generation")
func cleanupCannotDeleteAnotherTrashEntry() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let otherAccount = try requireAccount("other")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("plan".utf8), to: AccountLayout.planFile(account))
  let foreign = AccountLayout.trashEntry("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb")
  try opened.root.write(Data("keep".utf8), to: "\(foreign)/marker.txt")
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["generation"] = 2
  record["cleanup"] = [
    "installation": try #require(record["installation"] as? String),
    "account": account.rawValue,
    "trash": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    "marker": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    "phase": "barriers",
    "closedGeneration": 1,
  ]
  try opened.root.write(try JSONSerialization.data(withJSONObject: record), to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  #expect(try opened.root.exists("\(foreign)/marker.txt"))
  _ = otherAccount
}

@Test("the diagnostic reports the durable baseline when the diagnostic file is missing")
func diagnosticReadsTheDurableBaseline() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  var object = try #require(try JSONSerialization.jsonObject(with: current.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts.removeValue(forKey: "track")
  object["artifacts"] = artifacts
  let transport = FixtureTransport()
  await transport.prepare(current, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(
    PublishedFixture(version: current.version, manifest: try JSONSerialization.data(withJSONObject: object), artifacts: current.artifacts, paths: current.paths, profile: current.profile),
    account: account,
    profile: profile
  )
  _ = try await engine.sync(.foreground)
  try opened.root.unlinkRegularFile(try scopedOutcome(opened.root, account, kind: "diagnostic", profile: profile.rawValue, generation: 1, revision: "1"))
  let diagnostic = try #require(try await opened.store.diagnostic(for: account, activation: try await opened.store.activation().token))
  #expect(diagnostic.reason == "missing-field")
}

@Test("two stores can create the same missing root")
func concurrentRootCreationSucceeds() async throws {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("opd-root-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: url) }
  let gate = StorageGate(true)
  let first = DirectoryFileRoot(root: url, availability: gate)
  let second = DirectoryFileRoot(root: url, availability: gate)
  let arrival = NSCondition()
  let arrived = Mutex(0)
  RootOpenGate.shared.set { path in
    guard path == url.path else { return }
    arrival.lock()
    let count = arrived.withLock { value -> Int in
      value += 1
      return value
    }
    if count >= 2 { arrival.broadcast() }
    else { while arrived.withLock({ $0 }) < 2 { arrival.wait() } }
    arrival.unlock()
  }
  defer { RootOpenGate.shared.set(nil) }
  var failed: Error?
  do {
    try await withThrowingTaskGroup(of: Void.self) { group in
      group.addTask(executorPreference: DiskProbeExecutor()) { try first.write(Data("a".utf8), to: "a.txt") }
      group.addTask(executorPreference: DiskProbeExecutor()) { try second.write(Data("b".utf8), to: "b.txt") }
      try await group.waitForAll()
    }
  } catch {
    failed = error
  }
  #expect(failed == nil)
  #expect(try first.read("a.txt") == Data("a".utf8))
  #expect(try second.read("b.txt") == Data("b".utf8))
}

@Test("malformed watermark recovery does not trap")
func malformedWatermarkRecoveryDoesNotTrap() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("nope".utf8), to: AccountLayout.authorizationRecord(account))
  try opened.root.writeNoTruncate(Data((String(repeating: "9", count: 20) + "\n").utf8), to: AccountLayout.authorizationLock(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == Data("nope".utf8))
}

@Test("a recreated lock cannot reopen a retained plan")
func recreatedLockCannotReopenARetainedPlan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let plan = try opened.root.read(AccountLayout.planFile(account))
  try opened.root.unlinkRegularFile(AccountLayout.authorizationRecord(account))
  try opened.root.unlinkRegularFile(AccountLayout.authorizationHigh(account))
  try opened.root.unlinkRegularFile(AccountLayout.authorizationLock(account))
  try opened.root.write(Data(), to: AccountLayout.authorizationLock(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.read(AccountLayout.planFile(account)) == plan)
  #expect(try opened.root.exists(AccountLayout.authorizationRecord(account)) == false)
}

@Test("a replayed cleanup job cannot rename a newer installation")
func replayedCleanupCannotRenameANewerInstallation() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  try await opened.store.clearActiveSession()
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["cleanup"] = [
    "installation": try #require(record["installation"] as? String),
    "account": account.rawValue,
    "trash": "\(AccountLayout.encode(account.rawValue))-1",
    "marker": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    "phase": "pending",
    "closedGeneration": 1,
  ]
  try opened.root.write(try JSONSerialization.data(withJSONObject: record), to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.exists(AccountLayout.planFile(account)))
}

@Test("a barriers job cannot clear while its installation remains")
func barriersJobCannotClearWhileTheSourceRemains() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("plan".utf8), to: AccountLayout.planFile(account))
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["generation"] = 2
  record["cleanup"] = [
    "installation": try #require(record["installation"] as? String),
    "account": account.rawValue,
    "trash": "\(AccountLayout.encode(account.rawValue))-1",
    "marker": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    "phase": "barriers",
    "closedGeneration": 1,
  ]
  try opened.root.write(try JSONSerialization.data(withJSONObject: record), to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.exists(AccountLayout.planFile(account)))
  let kept = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  #expect(kept["cleanup"] != nil)
}

@Test("an identity file finishes a trash entry whose marker was already removed")
func identityFileFinishesAMarkerlessTrashEntry() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let marker = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
  let trash = "\(AccountLayout.encode(account.rawValue))-1"
  try opened.root.write(Data("private".utf8), to: "\(AccountLayout.trashEntry(trash))/kept.txt")
  let identity = try #require(opened.root.directoryIdentity(AccountLayout.trashEntry(trash)))
  try opened.root.write(Data("\(identity.device) \(identity.inode) \(marker)\n".utf8), to: AccountLayout.trashIdentity(trash))
  try opened.root.remove(AccountLayout.accountDirectory(account))
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["generation"] = 2
  record["transition"] = (record["transition"] as? Int ?? 0) + 1
  record["cleanup"] = [
    "installation": try #require(record["installation"] as? String),
    "account": account.rawValue,
    "trash": trash,
    "marker": marker,
    "phase": "barriers",
    "closedGeneration": 1,
  ]
  let body = try JSONSerialization.data(withJSONObject: record)
  try opened.root.write(body, to: AccountLayout.authorizationRecord(account))
  let installation = try #require(record["installation"] as? String)
  let transition = try #require(record["transition"] as? Int)
  try plantPending(opened.root, account, generation: 2, transition: transition, installation: installation, json: body)
  do {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  } catch {
    Issue.record("a verified trash identity did not finish cleanup")
  }
  #expect(try opened.root.exists("\(AccountLayout.trashEntry(trash))/kept.txt") == false)
}

@Test("an authorization record that cannot fit sign-out is not admitted")
func oversizedAuthorizationRecordIsNotAdmitted() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["pad"] = String(repeating: "x", count: PlanLimits.maxFileBytes - 300)
  let padded = try JSONSerialization.data(withJSONObject: record)
  try opened.root.write(padded, to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == padded)
}

@Test("a byte-identical commit releases its stage")
func identicalCommitReleasesTheStage() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  let entered = DispatchSemaphore(value: 0)
  let release = DispatchSemaphore(value: 0)
  let once = Mutex(false)
  opened.root.probe.set { event in
    if case .beforeRead(let path) = event, AccountLayout.isHiddenTemp(String(path.split(separator: "/").last ?? "")), !once.withLock({ $0 }) {
      once.withLock { $0 = true }
      entered.signal()
      release.wait()
    }
  }
  let suspended = Task(executorPreference: DiskProbeExecutor()) { try await engine.sync(.timer) }
  await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
    DispatchQueue.global().async {
      entered.wait()
      continuation.resume()
    }
  }
  let other = PlanStore(root: opened.root, clock: opened.clock)
  let otherTransport = FixtureTransport()
  await otherTransport.prepare(second, account: account, profile: profile)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await SyncEngine(store: other, transport: otherTransport).sync(.foreground) == .installed(second.version, activation: try await other.activation().token))
  release.signal()
  #expect(try await suspended.value == .rejected(reason: "stale-revision", updateNeeded: true, activation: try await opened.store.activation().token))
  let names = try opened.root.children(AccountLayout.accountDirectory(account))
  #expect(names.contains { AccountLayout.isHiddenTemp($0) } == false)
}

@Test("a durable baseline does not return a foreign profile id")
func durableBaselineRedactsAForeignProfile() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  var profiles = try #require(record["profiles"] as? [String: Any])
  var entry = try #require(profiles[profile.rawValue] as? [String: Any])
  entry["baseline"] = "missing-field:artifacts.profiles/beta/secret"
  entry["baselineRevision"] = "1"
  profiles[profile.rawValue] = entry
  record["profiles"] = profiles
  try opened.root.write(try JSONSerialization.data(withJSONObject: record), to: AccountLayout.authorizationRecord(account))
  let diagnostic = try #require(try await opened.store.diagnostic(for: account, activation: try await opened.store.activation().token))
  #expect(diagnostic.reason == "private-profile")
}

@Test("recovery rejects an exhausted generation")
func recoveryRejectsAnExhaustedGeneration() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("nope".utf8), to: AccountLayout.authorizationRecord(account))
  let exhausted = "18446744073709551615 18446744073709551615\n"
  try opened.root.write(Data(exhausted.utf8), to: AccountLayout.authorizationHigh(account))
  try opened.root.writeNoTruncate(Data(exhausted.utf8), to: AccountLayout.authorizationLock(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.recoverActiveSession(account: account, profile: profile, revision: "1", verified: [profile: "1"], bindSeal: false)
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == Data("nope".utf8))
}

@Test("sign-out stays pending until the closure is proved")
func signOutStaysPendingUntilClosureIsProved() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.unlinkRegularFile(AccountLayout.authorizationRecord(account))
  try opened.root.unlinkRegularFile(AccountLayout.authorizationHigh(account))
  try opened.root.unlinkRegularFile(AccountLayout.authorizationLock(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
}

@Test("a same-revision grant cannot remove a profile added after it was captured")
func sameRevisionGrantCannotRemoveANewerProfile() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let stale = PlanStore(root: opened.root, clock: opened.clock)
  try await stale.setActiveSession(account: account, profile: alpha, revision: "1")
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  try await opened.store.setOwnProfiles([alpha: "1", beta: "1"], activation: try await opened.store.activation().token)
  await #expect(throws: StoreFailure.self) {
    try await stale.setOwnProfiles([alpha: "1"], activation: try await stale.activation().token)
  }
  let record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  let profiles = try #require(record["profiles"] as? [String: Any])
  let betaEntry = try #require(profiles[beta.rawValue] as? [String: Any])
  #expect(betaEntry["removed"] as? Bool == false)
}

@Test("verified recovery binds the retained seal and rejects the old token")
func verifiedRecoveryBindsTheSeal() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let stale = try await opened.store.activation().token
  try opened.root.write(Data("nope".utf8), to: AccountLayout.authorizationRecord(account))
  _ = try await opened.store.recoverActiveSession(account: account, profile: profile, revision: "1", verified: [profile: "1"], bindSeal: true)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == fixture.version)
  await #expect(throws: StoreFailure.self) {
    _ = try await opened.store.readPlan(for: account, activation: stale)
  }
}

@Test("a missing lock cannot reopen a retained plan")
func missingLockCannotReopenARetainedPlan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let plan = try opened.root.read(AccountLayout.planFile(account))
  try opened.root.unlinkRegularFile(AccountLayout.authorizationRecord(account))
  try opened.root.unlinkRegularFile(AccountLayout.authorizationHigh(account))
  try opened.root.unlinkRegularFile(AccountLayout.authorizationLock(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.read(AccountLayout.planFile(account)) == plan)
  #expect(try opened.root.exists(AccountLayout.authorizationRecord(account)) == false)
}

@Test("a same-generation replay from before a revocation is not served")
func sameGenerationReplayIsNotServed() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  try await opened.store.setOwnProfiles([alpha: "1", beta: "1"], activation: try await opened.store.activation().token)
  let before = try opened.root.read(AccountLayout.authorizationRecord(account))
  try await opened.store.setOwnProfiles([alpha: "1"], activation: try await opened.store.activation().token)
  try opened.root.write(before, to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == before)
}

@Test("an exhausted generation counter does not trap and keeps the record")
func exhaustedGenerationCounterDoesNotTrap() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let generationDigits = String(UInt64(Int.max))
  let generation = String(repeating: "0", count: 20 - generationDigits.count) + generationDigits
  let transition = String(repeating: "0", count: 19) + "1"
  let mark = Data("\(generation) \(transition)\n".utf8)
  try opened.root.write(Data("nope".utf8), to: AccountLayout.authorizationRecord(account))
  try opened.root.write(mark, to: AccountLayout.authorizationHigh(account))
  try opened.root.writeNoTruncate(mark, to: AccountLayout.authorizationLock(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.recoverActiveSession(account: account, profile: profile, revision: "1", verified: [profile: "1"], bindSeal: false)
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == Data("nope".utf8))
}

@Test("cleanup does not mint proof for a markerless destination")
func cleanupDoesNotMintDestinationProof() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let marker = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
  let trash = "\(AccountLayout.encode(account.rawValue))-1"
  try opened.root.write(Data("private".utf8), to: "\(AccountLayout.trashEntry(trash))/kept.txt")
  try opened.root.remove(AccountLayout.accountDirectory(account))
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["generation"] = 2
  record["transition"] = (record["transition"] as? Int ?? 0) + 1
  record["cleanup"] = [
    "installation": try #require(record["installation"] as? String),
    "account": account.rawValue,
    "trash": trash,
    "marker": marker,
    "phase": "barriers",
    "closedGeneration": 1,
  ]
  try opened.root.write(try JSONSerialization.data(withJSONObject: record), to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.exists("\(AccountLayout.trashEntry(trash))/kept.txt"))
}

@Test("a retained plan written before activation is not served")
func retainedPlanBeforeActivationIsNotServed() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let preserved = Data("retained".utf8)
  try opened.root.write(preserved, to: AccountLayout.planFile(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.read(AccountLayout.planFile(account)) == preserved)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  await #expect(throws: StoreFailure.self) {
    try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  }
}

@Test("a lost authorization cannot reuse the previous installation")
func lostAuthorizationCannotReuseTheInstallation() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let first = PlanStore(root: opened.root, clock: opened.clock)
  let second = PlanStore(root: opened.root, clock: opened.clock)
  try await first.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await SyncEngine(store: first, transport: transport).sync(.foreground)
  try await second.setActiveSession(account: account, profile: profile, revision: "1")
  try await second.clearActiveSession()
  for path in [
    AccountLayout.authorizationRecord(account),
    AccountLayout.authorizationHigh(account),
    AccountLayout.authorizationLock(account),
  ] where try opened.root.exists(path) {
    try opened.root.unlinkRegularFile(path)
  }
  let replacement = PlanStore(root: opened.root, clock: opened.clock)
  try await replacement.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("replacement".utf8), to: AccountLayout.planFile(account))
  await #expect(throws: StoreFailure.self) {
    try await first.clearActiveSession()
  }
  #expect(try opened.root.exists(AccountLayout.planFile(account)))
  #expect(try opened.root.read(AccountLayout.planFile(account)) == Data("replacement".utf8))
}

@Test("a record restored before its watermarks advance is not replayed")
func recordRestoredBeforeWatermarksIsNotReplayed() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let prior = try opened.root.read(AccountLayout.authorizationRecord(account))
  let record = try #require(try JSONSerialization.jsonObject(with: prior) as? [String: Any])
  let installation = try #require(record["installation"] as? String)
  let generation = record["generation"] as? Int ?? 1
  let transition = (record["transition"] as? Int ?? 0) + 5
  var jumped = record
  jumped["transition"] = transition
  let body = try JSONSerialization.data(withJSONObject: jumped)
  let successor = SHA256.hex(of: body)
  let predecessor = SHA256.hex(of: prior)
  try opened.root.write(Data("\(generation) \(transition) \(installation) \(successor) \(predecessor)\n".utf8), to: AccountLayout.authorizationPending(account))
  try opened.root.write(body, to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == body)
}

@Test("a pending successor leaves the verified predecessor readable")
func pendingSuccessorLeavesThePredecessorReadable() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let prior = try opened.root.read(AccountLayout.authorizationRecord(account))
  let record = try #require(try JSONSerialization.jsonObject(with: prior) as? [String: Any])
  let installation = try #require(record["installation"] as? String)
  let transition = try #require(record["transition"] as? Int)
  let predecessor = SHA256.hex(of: prior)
  let successor = String(repeating: "cd", count: 32)
  try opened.root.write(
    Data("\(record["generation"] as? Int ?? 1) \(transition + 1) \(installation) \(successor) \(predecessor)\n".utf8),
    to: AccountLayout.authorizationPending(account)
  )
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  _ = try? await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.activation().accountID == account)
}
@Test("an ordinary activation withholds a plan recovered without a seal, and the pre-recovery token stays empty")
func unboundRecoveryStaysHeld() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await SyncEngine(store: opened.store, transport: transport).sync(.foreground)
  let other = PlanStore(root: opened.root, clock: opened.clock)
  try await other.setActiveSession(account: account, profile: profile, revision: "1")
  let previous = try await other.activation().token
  try opened.root.write(Data("nope".utf8), to: AccountLayout.authorizationRecord(account))
  _ = try await opened.store.recoverActiveSession(account: account, profile: profile, revision: "1", verified: [profile: "1"], bindSeal: false)
  let ordinary = PlanStore(root: opened.root, clock: opened.clock)
  try await ordinary.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await ordinary.readPlan(for: account, activation: try await ordinary.activation().token) == nil)
  #expect(try await ordinary.versionFloor(for: account, activation: try await ordinary.activation().token) == nil)
  #expect(try await other.readPlan(for: account, activation: previous) == nil)
  let published = try await SyncEngine(store: ordinary, transport: transport).sync(.foreground)
  switch published {
  case .installed(let version, _), .unchanged(let version, _):
    #expect(version == fixture.version)
  default:
    Issue.record("publication did not bind the recovered plan")
  }
  let later = PlanStore(root: opened.root, clock: opened.clock)
  try await later.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await later.readPlan(for: account, activation: try await later.activation().token)?.plan.version == fixture.version)
  #expect(try await later.versionFloor(for: account, activation: try await later.activation().token) == fixture.version)
  #expect(try await other.readPlan(for: account, activation: previous) == nil)
}

@Test("sign-out after an unbound recovery removes the predecessor directory")
func signOutAfterUnboundRecoveryRemovesThePredecessor() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await SyncEngine(store: opened.store, transport: transport).sync(.foreground)
  try opened.root.write(Data("nope".utf8), to: AccountLayout.authorizationRecord(account))
  _ = try await opened.store.recoverActiveSession(account: account, profile: profile, revision: "1", verified: [profile: "1"], bindSeal: false)
  try await opened.store.clearActiveSession()
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)) == false)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  let again = try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(again.accountID == account)
}

@Test("the first authorization record can resume before its watermark is stored")
func firstAuthorizationResumesBeforeTheWatermark() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  opened.root.probe.set { event in
    if case .beforeDirectorySync(let path) = event, path == AccountLayout.authorizationRecord(account) {
      throw StoreFailure.io("fsync")
    }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.exists(AccountLayout.authorizationPending(account)))
  #expect(try opened.root.exists(AccountLayout.authorizationRecord(account)))
  opened.root.probe.set(nil)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  let resumed = try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(resumed.accountID == account)
  #expect(try await reopened.activation().accountID == account)
  #expect(try opened.root.exists(AccountLayout.authorizationRecord(account)))
}

@Test("a zero source marker does not settle cleanup")
func zeroSourceMarkerDoesNotSettleCleanup() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("plan".utf8), to: AccountLayout.planFile(account))
  try opened.root.write(Data("0\n".utf8), to: AccountLayout.generationFile(account))
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["generation"] = 2
  record["transition"] = (record["transition"] as? Int ?? 0) + 1
  record["cleanup"] = [
    "installation": try #require(record["installation"] as? String),
    "account": account.rawValue,
    "trash": "\(AccountLayout.encode(account.rawValue))-1",
    "marker": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    "phase": "barriers",
    "closedGeneration": 1,
  ]
  let body = try JSONSerialization.data(withJSONObject: record)
  try opened.root.write(body, to: AccountLayout.authorizationRecord(account))
  let installation = try #require(record["installation"] as? String)
  let transition = try #require(record["transition"] as? Int)
  try plantPending(opened.root, account, generation: 2, transition: transition, installation: installation, json: body)
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.read(AccountLayout.planFile(account)) == Data("plan".utf8))
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == body)
}

@Test("a conflicting destination receipt is not deleted")
func conflictingDestinationReceiptIsNotDeleted() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let marker = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
  let trash = "\(AccountLayout.encode(account.rawValue))-1"
  try opened.root.write(Data("private".utf8), to: "\(AccountLayout.trashEntry(trash))/kept.txt")
  try opened.root.write(Data(marker.utf8), to: "\(AccountLayout.trashEntry(trash))/.signout")
  try opened.root.write(Data("9 9 \(marker)\n".utf8), to: AccountLayout.trashIdentity(trash))
  try opened.root.remove(AccountLayout.accountDirectory(account))
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["generation"] = 2
  record["transition"] = (record["transition"] as? Int ?? 0) + 1
  record["cleanup"] = [
    "installation": try #require(record["installation"] as? String),
    "account": account.rawValue,
    "trash": trash,
    "marker": marker,
    "phase": "barriers",
    "closedGeneration": 1,
  ]
  let body = try JSONSerialization.data(withJSONObject: record)
  try opened.root.write(body, to: AccountLayout.authorizationRecord(account))
  let installation = try #require(record["installation"] as? String)
  let transition = try #require(record["transition"] as? Int)
  try plantPending(opened.root, account, generation: 2, transition: transition, installation: installation, json: body)
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.exists("\(AccountLayout.trashEntry(trash))/kept.txt"))
}

@Test("a directory replaced after verification is not deleted")
func directoryReplacedAfterVerificationIsNotDeleted() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let marker = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
  let trash = "\(AccountLayout.encode(account.rawValue))-1"
  let destination = AccountLayout.trashEntry(trash)
  try opened.root.write(Data("private".utf8), to: "\(destination)/kept.txt")
  try opened.root.write(Data(marker.utf8), to: "\(destination)/.signout")
  let identity = try #require(opened.root.directoryIdentity(destination))
  try opened.root.write(Data("\(identity.device) \(identity.inode) \(marker)\n".utf8), to: AccountLayout.trashIdentity(trash))
  try opened.root.remove(AccountLayout.accountDirectory(account))
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["generation"] = 2
  record["transition"] = (record["transition"] as? Int ?? 0) + 1
  record["cleanup"] = [
    "installation": try #require(record["installation"] as? String),
    "account": account.rawValue,
    "trash": trash,
    "marker": marker,
    "phase": "barriers",
    "closedGeneration": 1,
  ]
  let body = try JSONSerialization.data(withJSONObject: record)
  try opened.root.write(body, to: AccountLayout.authorizationRecord(account))
  let installation = try #require(record["installation"] as? String)
  let transition = try #require(record["transition"] as? Int)
  try plantPending(opened.root, account, generation: 2, transition: transition, installation: installation, json: body)
  let replaced = Mutex(false)
  opened.root.probe.set { event in
    if case .beforeRemove(let path) = event, path == destination, !replaced.withLock({ $0 }) {
      replaced.withLock { $0 = true }
      let from = opened.url.appendingPathComponent(destination)
      let aside = opened.url.appendingPathComponent("\(destination)-aside")
      try FileManager.default.moveItem(at: from, to: aside)
      try opened.root.write(Data("replacement".utf8), to: "\(destination)/kept.txt")
    }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(replaced.withLock { $0 })
  #expect(try opened.root.read("\(destination)/kept.txt") == Data("replacement".utf8))
  #expect((try? opened.root.read("\(destination)-aside/kept.txt")) == Data("private".utf8))
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == body)
}

@Test("an eligible sync does not refresh a captured grant")
func eligibleSyncDoesNotRefreshACapturedGrant() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: alpha)
  let stale = PlanStore(root: opened.root, clock: opened.clock)
  try await stale.setActiveSession(account: account, profile: alpha, revision: "1")
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  try await opened.store.setOwnProfiles([alpha: "1", beta: "1"], activation: try await opened.store.activation().token)
  let granted = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  let grantedVersion = granted["grantVersion"] as? Int
  #expect(try await SyncEngine(store: stale, transport: transport).sync(.foreground) == .noActiveSession)
  await #expect(throws: StoreFailure.self) {
    try await stale.setOwnProfiles([alpha: "1"], activation: try await stale.activation().token)
  }
  let record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  let profiles = try #require(record["profiles"] as? [String: Any])
  let betaEntry = try #require(profiles[beta.rawValue] as? [String: Any])
  #expect(betaEntry["removed"] as? Bool == false)
  #expect(record["grantVersion"] as? Int == grantedVersion)
}

@Test("an exhausted transition cannot be incremented")
func exhaustedTransitionCannotBeIncremented() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("nope".utf8), to: AccountLayout.authorizationRecord(account))
  let mark = "00000000000000000001 \(String(UInt64(Int.max)))\n"
  try opened.root.write(Data(mark.utf8), to: AccountLayout.authorizationHigh(account))
  try opened.root.writeNoTruncate(Data(mark.utf8), to: AccountLayout.authorizationLock(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.recoverActiveSession(account: account, profile: profile, revision: "1", verified: [profile: "1"], bindSeal: false)
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == Data("nope".utf8))
  #expect(try opened.root.exists(AccountLayout.authorizationPending(account)) == false)
}

@Test("sign-out leaves another account's renamed trash entry")
func signOutLeavesAForeignTrashEntry() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let other = try requireAccount("other")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try opened.root.write(Data("plan".utf8), to: AccountLayout.planFile(account))
  let foreign = AccountLayout.trashEntry("\(AccountLayout.encode(other.rawValue))-1")
  try opened.root.write(Data("keep".utf8), to: "\(foreign)/kept.txt")
  try await opened.store.clearActiveSession()
  #expect(try opened.root.read("\(foreign)/kept.txt") == Data("keep".utf8))
}

@Test("a surviving first pending tuple does not name the next installation")
func survivingBootstrapPendingDoesNotReuseTheInstallation() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let stale = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
  try opened.root.write(Data("1 1 \(stale) \(String(repeating: "b", count: 64)) \(String(repeating: "c", count: 64))\n".utf8), to: AccountLayout.authorizationPending(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try opened.root.exists(AccountLayout.authorizationRecord(account)) == false)
  #expect(try opened.root.exists(AccountLayout.authorizationPending(account)))
}

@Test("a same-store grant update revokes the token that captured the previous map")
func grantUpdateRevokesTheCapturedToken() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  let captured = try await opened.store.activation().token
  try await opened.store.setOwnProfiles([alpha: "1", beta: "1"], activation: captured)
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setOwnProfiles([alpha: "1"], activation: captured)
  }
  let record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  let profiles = try #require(record["profiles"] as? [String: Any])
  let betaEntry = try #require(profiles[beta.rawValue] as? [String: Any])
  #expect(betaEntry["removed"] as? Bool == false)
}

@Test("a malformed grant version is not treated as zero")
func malformedGrantVersionIsRejected() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["grantVersion"] = 1.5
  let body = try JSONSerialization.data(withJSONObject: record)
  try opened.root.write(body, to: AccountLayout.authorizationRecord(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setOwnProfiles([profile: "1"], activation: try await opened.store.activation().token)
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == body)
}

@Test("case-distinct profiles do not share an outcome path")
func caseDistinctProfilesDoNotShareAnOutcomePath() throws {
  let account = try requireAccount("acct")
  let alpha = AccountLayout.outcome(account, kind: "pause", installation: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", generation: 1, profile: "alpha", revision: "1")
  let upper = AccountLayout.outcome(account, kind: "pause", installation: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", generation: 1, profile: "Alpha", revision: "1")
  #expect(alpha != upper)
  #expect(alpha.caseInsensitiveCompare(upper) != .orderedSame)
}

@Test("an opened stage drops its identity when the path is replaced")
func openedStageDropsItsIdentityWhenThePathIsReplaced() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  guard case .started(let attempt, let token, _, _, _) = try await opened.store.admitSync() else {
    Issue.record("the attempt was not admitted")
    return
  }
  let once = Mutex(false)
  opened.root.probe.set { event in
    if case .beforeRead(let path) = event, AccountLayout.isHiddenTemp(String(path.split(separator: "/").last ?? "")), !once.withLock({ $0 }) {
      once.withLock { $0 = true }
      if try opened.root.exists(path) { try opened.root.unlinkRegularFile(path) }
      try opened.root.write(Data("replaced".utf8), to: path)
    }
  }
  _ = try await opened.store.publish(
    attempt: attempt,
    activation: token,
    account: account,
    profile: profile,
    revision: "1",
    manifestBytes: fixture.manifest,
    artifacts: fixture.artifacts,
    profileBody: fixture.profile
  )
  #expect(await opened.store.stagingPath(attempt) == nil)
  #expect(await opened.store.holdsStageIdentity(attempt) == false)
}

@Test("a digest that matches neither side of a transition is not authorization")
func digestMismatchIsNotAuthorization() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let prior = try opened.root.read(AccountLayout.authorizationRecord(account))
  let record = try #require(try JSONSerialization.jsonObject(with: prior) as? [String: Any])
  let installation = try #require(record["installation"] as? String)
  let generation = record["generation"] as? Int ?? 1
  let transition = record["transition"] as? Int ?? 0
  let wrong = String(repeating: "ab", count: 32)
  try opened.root.write(Data("\(generation) \(transition) \(installation) \(wrong) \(wrong)\n".utf8), to: AccountLayout.authorizationPending(account))
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  }
  #expect(try opened.root.read(AccountLayout.authorizationRecord(account)) == prior)
}

@Test("a switch on another store blocks the previous store's release")
func switchOnAnotherStoreBlocksThePreviousRelease() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let other = try requireAccount("other")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await SyncEngine(store: opened.store, transport: transport).sync(.foreground)
  let token = try await opened.store.activation().token
  let second = PlanStore(root: opened.root, clock: opened.clock)
  try await second.setActiveSession(account: other, profile: profile, revision: "1")
  #expect(try await opened.store.readPlan(for: account, activation: token) == nil)
  if case .started = try await opened.store.admitSync() {
    Issue.record("the previous store was still admitted")
  }
}

@Test("unbound recovery can publish and then bind the seal")
func unboundRecoveryPublishesAndBindsTheSeal() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  try opened.root.write(Data("nope".utf8), to: AccountLayout.authorizationRecord(account))
  _ = try await opened.store.recoverActiveSession(account: account, profile: profile, revision: "1", verified: [profile: "1"], bindSeal: false)
  let published = try await engine.sync(.foreground)
  let token = try await opened.store.activation().token
  #expect(published == .installed(fixture.version, activation: token) || published == .unchanged(fixture.version, activation: token))
  #expect(try await opened.store.readPlan(for: account, activation: token)?.plan.version == fixture.version)
}

@Test("the longest legal outcome names fit in one filename")
func longestLegalOutcomeNamesFit() throws {
  let account = try requireAccount("acct")
  let profile = String(repeating: "p", count: 64)
  let revision = String(Int.max)
  for kind in ["diagnostic", "pause", "backoff"] {
    let path = AccountLayout.outcome(account, kind: kind, installation: String(repeating: "a", count: 8) + "-aaaa-aaaa-aaaa-aaaaaaaaaaaa", generation: 1, profile: profile, revision: revision)
    let base = path.split(separator: "/").last.map(String.init) ?? path
    #expect(base.utf8.count <= 255)
  }
}

@Test("a floor is withheld after the generation moves")
func floorIsWithheldAfterTheGenerationMoves() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await SyncEngine(store: opened.store, transport: transport).sync(.foreground)
  let token = try await opened.store.activation().token
  var record = try #require(try JSONSerialization.jsonObject(with: try opened.root.read(AccountLayout.authorizationRecord(account))) as? [String: Any])
  record["generation"] = 2
  let body = try JSONSerialization.data(withJSONObject: record)
  let installation = try #require(record["installation"] as? String)
  let transition = try #require(record["transition"] as? Int)
  try opened.root.write(body, to: AccountLayout.authorizationRecord(account))
  try plantPending(opened.root, account, generation: 2, transition: transition, installation: installation, json: body)
  try opened.root.write(Data("\(installation) 2\n".utf8), to: AccountLayout.generationFile(account))
  #expect(try await opened.store.versionFloor(for: account, activation: token) == nil)
}

// A disk probe may block while its peer has to run Swift code to release it.
// Give each such task its own queue so the pair can progress even with a single
// cooperative worker. Sharing one serial queue would deadlock the root barrier.
private final class DiskProbeExecutor: TaskExecutor {
  private let queue = DispatchQueue(label: "OPDKitTests.blocking-disk-probe")

  // Wait on this dedicated queue while the writer runs on its own queue.
  func waitForWriter(_ entered: DispatchSemaphore) async -> Bool {
    await withCheckedContinuation { continuation in
      queue.async {
        continuation.resume(returning: entered.wait(timeout: .now() + 30) == .success)
      }
    }
  }

  func enqueue(_ job: consuming ExecutorJob) {
    let work = UnownedJob(job)
    queue.async { work.runSynchronously(on: self.asUnownedTaskExecutor()) }
  }
}
