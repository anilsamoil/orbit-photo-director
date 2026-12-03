import Foundation
@testable import OPDKit
import Testing

@Test("a stale attempt cannot remove the new attempt's temp file")
func staleAttemptLeavesTheNewTempFile() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  guard case .started(let stale, let token, _, _) = try await opened.store.admitSync() else {
    Issue.record("the first attempt was not admitted")
    return
  }
  guard case .started(let fresh, _, _, _) = try await opened.store.admitSync() else {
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
  guard case .started(let attempt, let token, _, _) = try await opened.store.admitSync() else {
    Issue.record("the attempt was not admitted")
    return
  }
  try await opened.store.setOwnProfiles([profile: "2"])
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
    try await opened.store.setOwnProfiles([profile: ""])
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
  #expect(try await reopened.installedPlan(for: account) == nil)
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
  #expect(try await opened.store.installedPlan(for: account)?.version == second.version)
}
