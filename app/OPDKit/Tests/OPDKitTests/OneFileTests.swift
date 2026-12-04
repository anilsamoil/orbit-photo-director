import Foundation
import Synchronization
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif
@testable import OPDKit
import Testing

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
  let stalePath = AccountLayout.planTemp(account, attempt: stale.raw)
  let freshPath = AccountLayout.planTemp(account, attempt: fresh.raw)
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
  #expect(try opened.root.exists(stalePath) == false)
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

@Test("a non-file at the plan path is quarantined")
func nonFilePlanPathIsQuarantined() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let plan = opened.url.appendingPathComponent(AccountLayout.planFile(account))
  try FileManager.default.createDirectory(at: plan, withIntermediateDirectories: true)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: try requireProfile("alpha"), revision: "1")
  #expect(try await reopened.readPlan(for: account)?.plan == nil)
  #expect(!FileManager.default.fileExists(atPath: plan.path))
  let trash = opened.url.appendingPathComponent(AccountLayout.trashDirectory)
  let entries = try FileManager.default.contentsOfDirectory(atPath: trash.path)
  #expect(entries.isEmpty == false)
}

@Test("post-commit bookkeeping cannot fail a renamed plan")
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
    if case .beforeRemove(let path) = event, path == AccountLayout.diagnostic(account) {
      throw StoreFailure.io("bookkeeping")
    }
  }
  #expect(try await engine.sync(.timer) == .installed(second.version, activation: 1))
  #expect(try await opened.store.readPlan(for: account)?.plan.version == second.version)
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
  #expect(try await opened.store.readPlan(for: account)?.plan.version == fixture.version)
  try await opened.store.setOwnProfiles([:], activation: activation)
  #expect(try await opened.store.readPlan(for: account)?.plan == nil)
  #expect(try await opened.store.readPlan(for: account)?.artifacts["track"] == nil)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await opened.store.readPlan(for: account)?.plan == nil)
  #expect(try await engine.sync(.timer) == .noActiveSession)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "2")
  #expect(try await engine.sync(.foreground) == .installed(fixture.version, activation: 3))
  let handle = try #require(try await opened.store.readPlan(for: account))
  #expect(handle.plan.version == fixture.version)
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

@Test("a fifo at the plan path does not block and is quarantined")
func fifoPlanPathIsQuarantined() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let plan = opened.url.appendingPathComponent(AccountLayout.planFile(account))
  try FileManager.default.createDirectory(at: plan.deletingLastPathComponent(), withIntermediateDirectories: true)
  #expect(mkfifo(plan.path, S_IRUSR | S_IWUSR) == 0)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await opened.store.readPlan(for: account)?.plan == nil)
  #expect(!FileManager.default.fileExists(atPath: plan.path))
}

@Test("reopen sweeps typed temp files and trash entries for every account")
func reopenSweepsTypedTempsAndTrash() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let other = try requireAccount("other")
  try opened.root.write(Data("t".utf8), to: AccountLayout.planTemp(account, attempt: 4))
  try opened.root.write(Data("keep".utf8), to: "\(AccountLayout.accountDirectory(account))/note.txt")
  try opened.root.write(Data("o".utf8), to: AccountLayout.planTemp(other, attempt: 9))
  let entry = UUID().uuidString.lowercased()
  try opened.root.write(Data("q".utf8), to: AccountLayout.trashEntry(entry))
  try opened.root.write(Data("leave".utf8), to: "trash/keep.txt")
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  _ = try await reopened.activation()
  #expect(try opened.root.exists(AccountLayout.planTemp(account, attempt: 4)) == false)
  #expect(try opened.root.exists(AccountLayout.planTemp(other, attempt: 9)) == false)
  #expect(try opened.root.read("\(AccountLayout.accountDirectory(account))/note.txt") == Data("keep".utf8))
  #expect(try opened.root.exists(AccountLayout.trashEntry(entry)) == false)
  #expect(try opened.root.read("trash/keep.txt") == Data("leave".utf8))
  try opened.root.write(Data("a".utf8), to: AccountLayout.planTemp(account, attempt: 5))
  try opened.root.write(Data("b".utf8), to: AccountLayout.planTemp(other, attempt: 6))
  try await reopened.setActiveSession(account: account, profile: try requireProfile("alpha"), revision: "1")
  try await reopened.prepareForSync(account: account)
  #expect(try opened.root.exists(AccountLayout.planTemp(account, attempt: 5)) == false)
  #expect(try opened.root.read(AccountLayout.planTemp(other, attempt: 6)) == Data("b".utf8))
  let hidden = ".\(UUID().uuidString).tmp"
  try opened.root.write(Data("h".utf8), to: "\(AccountLayout.accountDirectory(account))/\(hidden)")
  let again = PlanStore(root: opened.root, clock: opened.clock)
  _ = try await again.activation()
  #expect(try opened.root.exists("\(AccountLayout.accountDirectory(account))/\(hidden)") == false)
}

@Test("a sealed plan missing track serves the baseline")
func sealedPlanMissingTrackServesTheBaseline() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  var object = try #require(try JSONSerialization.jsonObject(with: fixture.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts.removeValue(forKey: "track")
  object["artifacts"] = artifacts
  let manifest = try JSONSerialization.data(withJSONObject: object)
  let file = try PlanCodec.file(
    account: account.rawValue,
    profile: profile.rawValue,
    revision: "1",
    removals: [],
    floor: fixture.version.rawValue,
    payload: PlanCodec.payload(manifest: manifest, profile: fixture.profile, artifacts: [])
  )
  try opened.root.write(file, to: AccountLayout.planFile(account))
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await opened.store.readPlan(for: account) == nil)
  #expect(try await opened.store.versionFloor(for: account) == nil)
}

@Test("a failed plan invalidation leaves the verified plan in place")
func failedInvalidationLeavesTheVerifiedPlan() async throws {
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
  let activation = try await opened.store.activation().token
  opened.root.probe.set { event in
    if case .beforeRename(let path) = event, path.hasPrefix(AccountLayout.trashDirectory) {
      throw StoreFailure.io("rename")
    }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setOwnProfiles([:], activation: activation)
  }
  #expect(try await opened.store.readPlan(for: account)?.plan.version == fixture.version)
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

@Test("a retry after a failed plan rename returns unchanged only after the directory sync")
func unchangedWaitsUntilTheDirectorySyncSucceeds() async throws {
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
  #expect(try await engine.sync(.foreground) == .unchanged(newer.version, activation: 1))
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
  try opened.root.write(Data(#"{"failureCount":1,"nextAttemptAt":9999999999999}"#.utf8), to: AccountLayout.backoff(account))
  let activation = try await opened.store.activation().token
  try await opened.store.setOwnProfiles([profile: "2"], activation: activation)
  #expect(try opened.root.exists(AccountLayout.pause(account)) == false)
  #expect(try opened.root.exists(AccountLayout.backoff(account)) == false)
  await transport.prepare(fixture, account: account, profile: profile)
  #expect(try await engine.sync(.timer) == .installed(fixture.version, activation: activation))
}

@Test("reopen removes a hidden UUID temp file")
func reopenRemovesTheHiddenUUIDTemp() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let hidden = ".\(UUID().uuidString).tmp"
  try opened.root.write(Data("temp".utf8), to: "\(AccountLayout.accountDirectory(account))/\(hidden)")
  #expect(AccountLayout.isHiddenTemp(hidden))
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  _ = try await reopened.activation()
  #expect(try opened.root.exists("\(AccountLayout.accountDirectory(account))/\(hidden)") == false)
}
