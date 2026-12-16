import Foundation
import Synchronization
@testable import OPDKit
import Testing

private struct Scenario {
  let opened: OpenedStore
  let account: AccountID
  let profile: ProfileID
  let initial: Activation
  let fixture: PublishedFixture
  let transport: FixtureTransport
  var root: DirectoryFileRoot { opened.root }
  var store: PlanStore { opened.store }
  var record: String { AccountLayout.authorizationRecord(account) }
  var receipt: String { AccountLayout.cleanupReceipt(account) }
  var pending: String { AccountLayout.authorizationPending(account) }
  var transition: String { AccountLayout.planTransition(account) }
  var source: String { AccountLayout.accountDirectory(account) }
  var trash: String { "\(AccountLayout.encode(account.rawValue))-1" }
  var destination: String { AccountLayout.trashEntry(trash) }
  var stamp: String { AccountLayout.generationFile(account) }
  var plan: String { AccountLayout.planFile(account) }

  init(install: Bool = false) async throws {
    opened = try OpenedStore.make()
    account = try requireAccount("acct")
    profile = try requireProfile("alpha")
    initial = try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
    fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
    transport = FixtureTransport()
    await transport.prepare(fixture, account: account, profile: profile)
    if install {
      let installed = try await sync()
      try #require(installed == .installed(fixture.version, activation: initial.token))
    }
  }

  func close() {
    root.probe.set(nil)
    opened.close()
  }

  func other() -> PlanStore { PlanStore(root: root, clock: opened.clock) }

  @discardableResult
  func activate(_ other: PlanStore) async throws -> Activation {
    try await other.setActiveSession(account: account, profile: profile, revision: "1")
  }

  func sync(_ selected: PlanStore? = nil) async throws -> SyncOutcome {
    try await SyncEngine(store: selected ?? store, transport: transport).sync(.foreground)
  }

  func start() async throws -> AttemptID {
    guard case .started(let attempt, _, _, _, _) = try await store.admitSync() else { throw StoreFailure.io("admission") }
    return attempt
  }

  func outcome(_ kind: String) throws -> String {
    try scopedOutcome(root, account, kind: kind, profile: profile.rawValue, generation: 1, revision: "1")
  }

  func read(_ path: String) throws -> [String: Any] {
    try #require(JSONSerialization.jsonObject(with: root.read(path)) as? [String: Any])
  }

  func change(_ path: String, _ mutate: (inout [String: Any]) throws -> Void) throws {
    var object = try read(path)
    try mutate(&object)
    try root.write(JSON.data(from: object), to: path)
  }

  func intent() throws -> SignOutJob {
    let installation = try #require(try read(record)["installation"] as? String)
    return SignOutJob(account: account.rawValue, trash: trash, marker: UUID().uuidString.lowercased(),
      phase: "pending", closedGeneration: 1, installation: installation)
  }

  func plantReceipt() throws {
    try root.write(JSON.data(from: intent().object), to: receipt)
  }

  func interruptClear(_ event: DiskEvent) async throws {
    let hit = Mutex(false)
    root.probe.set { observed in
      if observed == event {
        hit.withLock { $0 = true }
        throw StoreFailure.io("interrupted")
      }
    }
    await #expect(throws: StoreFailure.self) { try await store.clearActiveSession() }
    root.probe.set(nil)
    try #require(hit.withLock { $0 })
  }

  func recover(_ selected: PlanStore, bind: Bool = false) async throws -> Activation {
    try root.write(Data("lost".utf8), to: record)
    return try await selected.recoverActiveSession(account: account, profile: profile, revision: "1",
      verified: [profile: "1"], bindSeal: bind)
  }
}

@Test func interruptedAuthorizationPreservesPredecessor() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let before = try t.root.read(t.record)
  t.root.probe.set { if $0 == .beforeRename(t.record) { throw StoreFailure.io("interrupted") } }
  await #expect(throws: StoreFailure.self) { try await t.store.setOwnProfiles([:], activation: t.initial.token) }
  t.root.probe.set(nil)
  #expect(try t.root.exists(t.pending))
  #expect(try t.root.read(t.record) == before)
  let reopened = t.other()
  let result = try? await t.activate(reopened)
  #expect(result?.accountID == t.account)
  #expect(try !t.root.exists(t.pending))
  #expect(try t.read(t.record)["transition"] as? Int == 2)
}

@Test func authorizationReadbackWithoutBytesResumes() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let published = Mutex(false)
  let failed = Mutex(false)
  t.root.probe.set { event in
    if event == .afterRename(t.record) { published.withLock { $0 = true } }
    if event == .beforeRead(t.record), published.withLock({ $0 }) {
      failed.withLock { $0 = true }
      throw StoreFailure.io("read")
    }
  }
  await #expect(throws: StoreFailure.self) { try await t.store.setOwnProfiles([t.profile: "2"], activation: t.initial.token) }
  t.root.probe.set(nil)
  #expect(failed.withLock { $0 })
  #expect(try t.root.exists(t.pending))
  let reopened = t.other()
  let activation = try? await reopened.setActiveSession(account: t.account, profile: t.profile, revision: "2")
  #expect(activation?.accountID == t.account)
  #expect(try !t.root.exists(t.pending))
  #expect(try t.read(t.record)["transition"] as? Int == 3)
}

@Test func thirdReadbackPreservesTransition() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let once = Mutex(false)
  t.root.probe.set { event in
    if event == .afterRename(t.record), !once.withLock({ $0 }) {
      once.withLock { $0 = true }
      try t.root.write(Data("unknown".utf8), to: t.record)
    }
  }
  await #expect(throws: StoreFailure.self) { try await t.store.setOwnProfiles([:], activation: t.initial.token) }
  t.root.probe.set(nil)
  #expect(once.withLock { $0 })
  #expect(try t.root.exists(t.pending))
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect(try t.root.exists(t.pending))
}

@Test func absentPredecessorSettlesBeforeBootstrap() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let other = try requireAccount("new")
  let pending = AccountLayout.authorizationPending(other)
  let record = AccountLayout.authorizationRecord(other)
  t.root.probe.set { if $0 == .beforeRename(record) { throw StoreFailure.io("interrupted") } }
  await #expect(throws: StoreFailure.self) {
    try await t.store.setActiveSession(account: other, profile: t.profile, revision: "1")
  }
  t.root.probe.set(nil)
  let old = try t.root.read(pending)
  #expect(String(decoding: old, as: UTF8.self).hasSuffix(" absent\n"))
  let settled = Mutex(false)
  t.root.probe.set { event in
    if event == .beforeRename(pending) { settled.withLock { $0 = (try? t.root.exists(pending)) == false } }
  }
  let result = try? await t.other().setActiveSession(account: other, profile: t.profile, revision: "1")
  #expect(settled.withLock { $0 })
  #expect(result?.accountID == other)
  #expect((try? t.read(record)["transition"] as? Int) == 1)
}

@Test func transientPredecessorCannotPublishAbsence() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let current = try t.root.read(t.record)
  let reads = Mutex(0)
  t.root.probe.set { event in
    if event == .beforeRead(t.record) { reads.withLock { $0 += 1 } }
    if event == .beforeRename(t.pending) { throw StoreFailure.io("stop") }
  }
  await #expect(throws: StoreFailure.self) { try await t.store.setOwnProfiles([:], activation: t.initial.token) }
  let index = reads.withLock { $0 }
  let remaining = Mutex(index)
  t.root.probe.set { event in
    if event == .beforeRead(t.record), remaining.withLock({ $0 -= 1; return $0 == 0 }) {
      throw StoreFailure.io("read")
    }
  }
  await #expect(throws: StoreFailure.self) { try await t.store.setOwnProfiles([:], activation: t.initial.token) }
  t.root.probe.set(nil)
  #expect(remaining.withLock { $0 } == 0)
  #expect(try !t.root.exists(t.pending))
  #expect(try t.root.read(t.record) == current)
}

@Test func receiptBlocksEveryLateWriter() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let attempt = try await t.start()
  let before = try t.root.read(t.record)
  try t.plantReceipt()
  let paused = try await t.store.pauseAttempt(attempt, t.initial.token, t.account)
  #expect(try !t.root.exists(t.outcome("pause")))
  #expect(paused == .superseded)
  let rejection = PlanRejection(reason: "missing-field:artifacts.track", updateNeeded: true, backsOff: true)
  let failed = try await t.store.failAttempt(attempt, t.initial.token, t.account, rejection)
  #expect(try !t.root.exists(t.outcome("backoff")))
  #expect(try !t.root.exists(t.outcome("diagnostic")))
  #expect(try t.root.read(t.record) == before)
  #expect(failed == .superseded)
  await #expect(throws: StoreFailure.self) { try await t.store.setOwnProfiles([:], activation: t.initial.token) }
  #expect(try t.root.read(t.record) == before)
  #expect(try await t.store.admitSync() == .noSession)
  #expect(try await t.store.readPlan(for: t.account, activation: t.initial.token) == nil)
  #expect(try await t.store.versionFloor(for: t.account, activation: t.initial.token) == nil)
}

@Test func cachedReceiptMismatchCannotAdvance() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.bytes(t.record))
  try t.change(t.receipt) { $0["marker"] = UUID().uuidString.lowercased() }
  let before = try t.root.read(t.receipt)
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  #expect((try? t.root.read(t.receipt)) == before)
  #expect(try t.root.exists(t.source))
}

@Test func conflictingIntentCannotResumeJob() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.beforeRename(t.destination))
  let original = try t.root.read(t.record)
  try t.change(t.receipt) { $0["marker"] = UUID().uuidString.lowercased() }
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect(try t.root.read(t.record) == original)
  #expect(try t.root.exists(t.source))
}

@Test func cachedCleanupChecksInstallation() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.beforeRename(t.destination))
  let original = try t.root.read(t.record)
  try t.change(t.record) { record in
    var job = try #require(record["cleanup"] as? [String: Any])
    job["installation"] = UUID().uuidString.lowercased()
    record["cleanup"] = job
  }
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  #expect(try t.root.exists(t.source))
  #expect(try t.root.read(t.record) != original)
  #expect(try t.read(t.record)["cleanup"] != nil)
}

@Test func interruptionAfterJobClearFinishesOnRestart() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try t.root.remove(t.source)
  try await t.interruptClear(.beforeRemove(t.receipt))
  #expect(try t.root.exists(t.receipt))
  #expect(try t.read(t.record)["cleanup"] == nil)
  #expect(try !t.root.exists(t.source))
  let result = try? await t.activate(t.other())
  #expect(result?.accountID == t.account)
  #expect(try !t.root.exists(t.receipt))
}

@Test func receiptDoesNotRetireOverUnknownSource() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.beforeRemove(t.receipt))
  let replacement = UUID().uuidString.lowercased()
  try t.root.write(Data("\(replacement) 2\n".utf8), to: t.stamp)
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect(try t.root.exists(t.receipt))
  try t.change(t.record) { $0["installation"] = replacement }
  try t.root.write(Data("\(replacement) 3\n".utf8), to: t.stamp)
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect(try t.root.exists(t.receipt))
  try t.root.write(Data("\(replacement) 2\n".utf8), to: t.stamp)
  let result = try? await t.activate(t.other())
  #expect(result?.accountID == t.account)
  #expect(try !t.root.exists(t.receipt))
  #expect(try t.root.read(t.stamp) == Data("\(replacement) 2\n".utf8))
}

@Test func cachedReplayLeavesReopenedInstallation() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.beforeRename(t.destination))
  let replacement = t.other()
  _ = try await t.activate(replacement)
  _ = try await t.sync(replacement)
  let before = try t.root.read(t.record)
  let plan = try t.root.read(t.plan)
  let cleared = try? await t.store.clearActiveSession()
  #expect(cleared != nil)
  #expect(try t.root.read(t.record) == before)
  #expect((try? t.root.read(t.plan)) == plan)
  #expect(try !t.root.exists(t.receipt))
}

@Test func switchedCommitAndFreshAdmissionFail() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let attempt = try await t.start()
  let b = t.other()
  try await b.setActiveSession(account: requireAccount("another"), profile: t.profile, revision: "1")
  let committed = try? await t.store.publish(attempt: attempt, activation: t.initial.token, account: t.account,
    profile: t.profile, revision: "1", manifestBytes: t.fixture.manifest, artifacts: t.fixture.artifacts, profileBody: t.fixture.profile)
  #expect(try !t.root.exists(t.plan))
  #expect(committed == .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false)))
  #expect(try await t.store.admitSync() == .noSession)
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  try await b.clearActiveSession()
  #expect(try await t.store.admitSync() == .noSession)
  #expect(try t.root.exists(t.source))
}

@Test func switchBackDoesNotAuthorizeOlderSession() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let b = t.other()
  try await b.setActiveSession(account: requireAccount("another"), profile: t.profile, revision: "1")
  try await b.clearActiveSession()
  #expect(try await t.store.readPlan(for: t.account, activation: t.initial.token) == nil)
  let current = try await t.activate(b)
  #expect(try await t.store.readPlan(for: t.account, activation: t.initial.token) == nil)
  #expect(try await b.readPlan(for: t.account, activation: current.token)?.plan.version == t.fixture.version)
}

@Test func reopenedAccountRefusesLateMutations() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let attempt = try await t.start()
  let b = t.other()
  try await t.activate(b)
  let prior = try t.root.read(t.record)
  let outcome = try await t.store.failAttempt(attempt, t.initial.token, t.account,
    PlanRejection(reason: "missing-field:track", updateNeeded: true, backsOff: true))
  #expect(outcome == .superseded)
  #expect(try !t.root.exists(t.outcome("diagnostic")))
  #expect(try !t.root.exists(t.outcome("backoff")))
  #expect(try t.root.read(t.record) == prior)
  await #expect(throws: StoreFailure.self) { try await t.store.setOwnProfiles([:], activation: t.initial.token) }
  #expect(try t.root.read(t.record) == prior)
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  #expect(try !t.root.exists(t.receipt))
  #expect(try t.root.read(t.record) == prior)
}

@Test func lateOutcomeAfterReinstallationWritesNothing() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let attempt = try await t.start()
  let b = t.other()
  try await t.activate(b)
  try await b.clearActiveSession()
  try await t.activate(b)
  let prior = try t.root.read(t.record)
  let files = try t.root.children(t.source)
  #expect(try await t.store.pauseAttempt(attempt, t.initial.token, t.account) == .superseded)
  let result = try await t.store.failAttempt(attempt, t.initial.token, t.account,
    PlanRejection(reason: "missing-field:track", updateNeeded: true, backsOff: true))
  #expect(result == .superseded)
  #expect(try t.root.children(t.source) == files)
  #expect(try t.root.read(t.record) == prior)
}

@Test func recoveryOwnsDeviceAndSupersedesOldSelection() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let b = t.other()
  try await b.setActiveSession(account: requireAccount("another"), profile: t.profile, revision: "1")
  let recovered = t.other()
  let session = try await t.recover(recovered, bind: true)
  #expect(try await b.admitSync() == .noSession)
  #expect(try await recovered.readPlan(for: t.account, activation: session.token)?.plan.version == t.fixture.version)
  #expect(try await t.store.readPlan(for: t.account, activation: t.initial.token) == nil)
}

@Test func unboundRecoveryCanSignOutBeforePublish() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  _ = try await t.recover(t.store)
  let done = try? await t.store.clearActiveSession()
  #expect(done != nil)
  #expect(try !t.root.exists(t.source))
  let result = try? await t.activate(t.other())
  #expect(result?.accountID == t.account)
}

@Test(arguments: ["old", "missing", "empty"])
func freshPublicationBindsRecoveredStamp(_ shape: String) async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let recovered = t.other()
  if shape == "missing" { try t.root.unlinkRegularFile(t.stamp) }
  if shape == "empty" { try t.root.write(Data(), to: t.stamp) }
  let session = try await t.recover(recovered)
  let next = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  await t.transport.prepare(next, account: t.account, profile: t.profile)
  let renamed = Mutex(false)
  t.root.probe.set { if $0 == .afterRename(t.plan) { renamed.withLock { $0 = true } } }
  let result = try? await t.sync(recovered)
  #expect(result == .installed(next.version, activation: session.token))
  #expect(renamed.withLock { $0 })
  let later = t.other()
  let current = try await t.activate(later)
  #expect(try await later.readPlan(for: t.account, activation: current.token)?.plan.version == next.version)
  #expect(try await later.versionFloor(for: t.account, activation: current.token) == next.version)
  #expect(try await t.store.readPlan(for: t.account, activation: t.initial.token) == nil)
}

@Test func sourceSwapAtMoveCannotRenameReplacement() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let moved = Mutex(false)
  t.root.probe.set { event in
    if event == .beforeRename(t.destination), !moved.withLock({ $0 }) {
      moved.withLock { $0 = true }
      try t.root.rename(t.source, to: t.source + "-aside")
      try t.root.write(Data("other".utf8), to: t.plan)
    }
  }
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  #expect(moved.withLock { $0 })
  #expect(try !t.root.exists(t.destination))
  #expect((try? t.root.read(t.plan)) == Data("other".utf8))
  #expect(try t.read(t.record)["cleanup"] != nil)
}

@Test func destinationCreatedAtRenameSurvives() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let planted = Mutex(false)
  t.root.probe.set { event in
    if event == .beforeRename(t.destination), !planted.withLock({ $0 }) {
      planted.withLock { $0 = true }
      try FileManager.default.createDirectory(at: t.root.fileURL(t.destination), withIntermediateDirectories: true)
    }
  }
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  #expect(planted.withLock { $0 })
  #expect(try t.root.exists(t.source))
  #expect(try t.root.exists(t.destination))
  #expect(try !t.root.exists(t.destination + "/.generation"))
}

@Test func destinationSwappedDuringReceiptCheck() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.beforeRemove(t.destination))
  let swapped = Mutex(false)
  let attemptedDeletion = Mutex(false)
  t.root.probe.set { event in
    if event == .beforeRemove(t.destination) { attemptedDeletion.withLock { $0 = true } }
    if event == .beforeRead(AccountLayout.trashIdentity(t.trash)), !swapped.withLock({ $0 }) {
      swapped.withLock { $0 = true }
      try t.root.rename(t.destination, to: t.destination + "-aside")
      try t.root.write(Data("replacement".utf8), to: t.destination + "/child")
    }
  }
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect(swapped.withLock { $0 })
  #expect(!attemptedDeletion.withLock { $0 })
  #expect((try? t.root.read(t.destination + "/child")) == Data("replacement".utf8))
  #expect(try t.read(t.record)["cleanup"] != nil)
}

@Test func conflictingIdentityPreventsRenamedAdvance() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.syncedDirectory(AccountLayout.trashDirectory))
  let before = try t.root.read(t.record)
  try t.root.write(Data("wrong".utf8), to: AccountLayout.trashIdentity(t.trash))
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect(try t.root.read(t.record) == before)
  #expect(try t.root.exists(t.destination + "/.signout"))
}

@Test func traversalRefusesChangedChildIdentity() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try t.root.write(Data("original".utf8), to: t.source + "/nested/child")
  let path = t.destination + "/nested/child"
  let swapped = Mutex(false)
  t.root.probe.set { event in
    if event == .beforeRemove(path), !swapped.withLock({ $0 }) {
      swapped.withLock { $0 = true }
      try t.root.rename(path, to: path + "-aside")
      try t.root.write(Data("replacement".utf8), to: path)
    }
  }
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  #expect(swapped.withLock { $0 })
  #expect((try? t.root.read(path)) == Data("replacement".utf8))
  #expect(try t.read(t.record)["cleanup"] != nil)
}

@Test func stageReplacementAtRetirementSurvives() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let attempt = try await t.start()
  let path = try #require(await t.store.stagingPath(attempt))
  let replacement = Data("replacement".utf8)
  let swapped = Mutex(false)
  t.root.probe.set { event in
    if event == .beforeRemove(path) {
      swapped.withLock { $0 = true }
      try t.root.rename(path, to: path + "-aside")
      try t.root.write(replacement, to: path)
    }
  }
  try t.root.write(Data("old".utf8), to: path)
  let held = try t.root.pinDirectory(t.source)
  try #require(held != nil)
  let attrs = try FileManager.default.attributesOfItem(atPath: t.root.fileURL(path).path)
  let device = try #require(attrs[.systemNumber] as? NSNumber)
  let inode = try #require(attrs[.systemFileNumber] as? NSNumber)
  try t.root.unlinkIfMatches(path, device: device.uint64Value, inode: inode.uint64Value)
  #expect(swapped.withLock { $0 })
  #expect((try? t.root.read(path)) == replacement)
  await t.store.discardAttempt(account: t.account, attempt: attempt)
}

@Test(arguments: ["before", "after", "retire", "bind", "stamp"])
func publicationFaultSettlesOnRestart(_ fault: String) async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let current = t.other()
  _ = try await t.recover(current)
  let next = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  await t.transport.prepare(next, account: t.account, profile: t.profile)
  let event: DiskEvent
  switch fault {
  case "before": event = .beforeRename(t.plan)
  case "after": event = .afterRename(t.plan)
  case "retire": event = .beforeRemove(t.transition)
  case "bind": event = .beforeRename(t.record)
  default: event = .beforeRename(t.stamp)
  }
  let tripped = Mutex(false)
  t.root.probe.set { observed in
    if observed == event {
      tripped.withLock { $0 = true }
      throw StoreFailure.io("interrupted")
    }
  }
  await #expect(throws: StoreFailure.self) { try await t.sync(current) }
  t.root.probe.set(nil)
  #expect(tripped.withLock { $0 })
  #expect(try t.root.exists(t.transition))
  let later = t.other()
  let result = try? await t.activate(later)
  #expect(result?.accountID == t.account)
  #expect(try !t.root.exists(t.transition))
  let session = try await later.activation()
  let plan = try? await later.readPlan(for: t.account, activation: session.token)
  #expect(plan?.plan.version == (fault == "before" ? nil : next.version))
  let retried = try? await t.sync(later)
  let expected: SyncOutcome = fault == "before" ? .installed(next.version, activation: session.token)
    : .unchanged(next.version, activation: session.token)
  #expect(retried == expected)
  #expect((try? await later.versionFloor(for: t.account, activation: session.token)) == next.version)
}

@Test func absentPlanPredecessorSettles() async throws {
  let t = try await Scenario()
  defer { t.close() }
  t.root.probe.set { if $0 == .beforeRename(t.plan) { throw StoreFailure.io("rename") } }
  await #expect(throws: StoreFailure.self) { try await t.sync() }
  t.root.probe.set(nil)
  #expect(try t.root.exists(t.transition))
  let activation = try? await t.activate(t.other())
  #expect(activation?.accountID == t.account)
  #expect(try !t.root.exists(t.transition))
  #expect(try !t.root.exists(t.plan))
}

@Test func pendingSuccessorDoesNotAuthorizeRelease() async throws {
  let t = try await Scenario()
  defer { t.close() }
  t.root.probe.set { if $0 == .afterRename(t.plan) { throw StoreFailure.io("interrupted") } }
  await #expect(throws: StoreFailure.self) { try await t.sync() }
  t.root.probe.set(nil)
  #expect(try t.root.exists(t.transition))
  #expect(try await t.store.servingSnapshot(activation: t.initial.token) == nil)
  #expect(try await t.store.versionFloor(for: t.account, activation: t.initial.token) == nil)
  #expect(try await t.store.readPlan(for: t.account, activation: t.initial.token)?.plan.version == t.fixture.version)
}

@Test func interruptedSuccessorRetiresBaseline() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let attempt = try await t.start()
  _ = try await t.store.failAttempt(attempt, t.initial.token, t.account,
    PlanRejection(reason: "missing-field:track", updateNeeded: true, backsOff: false))
  t.root.probe.set { if $0 == .afterRename(t.plan) { throw StoreFailure.io("interrupt") } }
  await #expect(throws: StoreFailure.self) { try await t.sync() }
  t.root.probe.set(nil)
  let later = t.other()
  let session = try? await t.activate(later)
  let release = try #require(session)
  #expect(try await later.readPlan(for: t.account, activation: release.token)?.plan.version == t.fixture.version)
}

@Test func preStageIdenticalReconcilesBinding() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let session = try await t.recover(t.store)
  let result = try? await t.sync()
  #expect(result == .unchanged(t.fixture.version, activation: session.token))
  #expect(try !t.root.exists(t.transition))
  #expect(try await t.store.readPlan(for: t.account, activation: session.token)?.plan.version == t.fixture.version)
}

@Test func postStageIdenticalReconcilesAndReleasesStage() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let copied = Mutex(false)
  await t.store.setAfterSeal { path in
    if let data = try? t.root.read(path) {
      do {
        try t.root.write(data, to: t.plan)
        copied.withLock { $0 = true }
      } catch { Issue.record("could not publish identical bytes") }
    }
  }
  let result = try? await t.sync()
  #expect(copied.withLock { $0 })
  #expect(result == .unchanged(t.fixture.version, activation: t.initial.token))
  #expect(try t.root.children(t.source).filter(AccountLayout.isHiddenTemp).isEmpty)
  #expect(try !t.root.exists(t.transition))
  #expect(try await t.store.readPlan(for: t.account, activation: t.initial.token)?.plan.version == t.fixture.version)
}

@Test func releaseRejectsNilSeal() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  try t.change(t.record) { $0["seal"] = nil }
  #expect(try await t.store.readPlan(for: t.account, activation: t.initial.token) == nil)
  #expect(try await t.store.versionFloor(for: t.account, activation: t.initial.token) == nil)
}

@Test(arguments: ["baseline", "sidecar", "grant", "revision"])
func diagnosticRevalidatesEvidence(_ change: String) async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let attempt = try await t.start()
  let reason = change == "baseline" ? "missing-field:track" : "hash-mismatch:track"
  _ = try await t.store.failAttempt(attempt, t.initial.token, t.account,
    PlanRejection(reason: reason, updateNeeded: true, backsOff: false))
  let before = try await t.store.diagnostic(for: t.account, activation: t.initial.token)
  try #require(before != nil)
  let seen = Mutex(0)
  let path = try t.outcome("diagnostic")
  t.root.probe.set { event in
    guard event == .beforeRead("authorization"), seen.withLock({ $0 += 1; return $0 == 2 }) else { return }
    switch change {
    case "sidecar":
      try t.change(path) { $0["recordedAt"] = 12 }
    case "grant":
      try t.change(t.record) { $0["grantVersion"] = 42 }
    default:
      try t.change(t.record) { record in
        var entries = try #require(record["profiles"] as? [String: [String: Any]])
        if change == "baseline" { entries["alpha"]?["baseline"] = "invalid-plan" }
        else { entries["alpha"]?["revision"] = "2" }
        record["profiles"] = entries
      }
    }
  }
  let stale = try await t.store.diagnostic(for: t.account, activation: t.initial.token)
  #expect(seen.withLock { $0 } == 2)
  #expect(stale == nil)
}

@Test func backoffReadAndUpdateRequireInstallation() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let path = try t.outcome("backoff")
  let body: [String: Any] = ["account": t.account.rawValue, "profile": t.profile.rawValue,
    "installation": UUID().uuidString.lowercased(), "generation": 1, "revision": "1", "failureCount": 10,
    "nextAttemptAt": Int(epoch.timeIntervalSince1970 * 1000) + 300_000]
  try t.root.write(JSON.data(from: body), to: path)
  let attempt = try? await t.start()
  let admitted = try #require(attempt)
  _ = try await t.store.failAttempt(admitted, t.initial.token, t.account,
    PlanRejection(reason: "hash-mismatch:track", updateNeeded: true, backsOff: true))
  #expect(try t.read(path)["failureCount"] as? Int == 1)
}

@Test func incomingActivationRemovesOwnHolds() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let pause = try t.outcome("pause")
  let backoff = try t.outcome("backoff")
  let intent = try t.intent()
  let body: [String: Any] = ["account": t.account.rawValue, "profile": t.profile.rawValue,
    "installation": intent.installation, "generation": 1, "revision": "1", "failureCount": 4,
    "nextAttemptAt": Int(epoch.timeIntervalSince1970 * 1000) + 300_000]
  try t.root.write(JSON.data(from: body), to: pause)
  try t.root.write(JSON.data(from: body), to: backoff)
  try await t.store.setActiveSession(account: requireAccount("other"), profile: t.profile, revision: "1")
  try await t.activate(t.store)
  #expect(try !t.root.exists(pause))
  #expect(try !t.root.exists(backoff))
}

@Test func staleMapAfterActivationCannotEraseGrant() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let owner = try t.root.read(AccountLayout.sessionOwner())
  let b = t.other()
  try await b.setActiveSession(account: t.account, profile: requireProfile("beta"), revision: "1")
  let prior = try t.root.read(t.record)
  // Isolate the grant-version fence by restoring the original selection.
  try t.root.write(owner, to: AccountLayout.sessionOwner())
  await #expect(throws: StoreFailure.self) { try await t.store.setOwnProfiles([t.profile: "1"], activation: t.initial.token) }
  #expect(try t.root.read(t.record) == prior)
}

private func setCounters(_ t: Scenario, generation: Int, transition: Int) throws {
  try t.change(t.record) {
    $0["generation"] = generation
    $0["transition"] = transition
  }
  let mark = Data(String(format: "%020lld %020lld\n", Int64(generation), Int64(transition)).utf8)
  try t.root.write(mark, to: AccountLayout.authorizationHigh(t.account))
  try t.root.write(mark, to: AccountLayout.authorizationLock(t.account))
  let job = try t.intent()
  try t.root.write(Data("\(job.installation) \(generation)\n".utf8), to: t.stamp)
}

@Test(arguments: ["generation", "transition"])
func signOutPreflightsEveryPhase(_ exhausted: String) async throws {
  let t = try await Scenario()
  defer { t.close() }
  let generation = exhausted == "generation" ? Int.max : 1
  let transition = exhausted == "transition" ? Int.max - 4 : 10
  try setCounters(t, generation: generation, transition: transition)
  let current = t.other()
  let activated = try? await t.activate(current)
  try #require(activated?.accountID == t.account)
  let before = try t.root.read(t.record)
  let selection = try t.root.read(AccountLayout.sessionOwner())
  await #expect(throws: StoreFailure.self) { try await current.clearActiveSession() }
  #expect(try t.root.read(t.record) == before)
  #expect(try t.root.read(AccountLayout.sessionOwner()) == selection)
  #expect(try !t.root.exists(t.receipt))
  #expect(try !t.root.exists(t.pending))
}

@Test func exhaustedRecoveryDoesNotWriteStamp() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  try setCounters(t, generation: 1, transition: Int.max)
  let stamp = try t.root.read(t.stamp)
  await #expect(throws: StoreFailure.self) { try await t.recover(t.store, bind: true) }
  #expect(try t.root.read(t.stamp) == stamp)
  #expect(try !t.root.exists(t.pending))
}

@Test func nearCeilingGrantsFinishMandatoryWrites() async throws {
  let t = try await Scenario()
  defer { t.close() }
  var grants = [t.profile: "1"]
  let samples = try t.read(t.record)
  let base = try JSON.data(from: samples).count
  let prefix = String(repeating: "p", count: 56)
  let sample = prefix + "00000000"
  let entry = try JSON.data(from: [sample: ["removed": false, "revision": "1"] as [String: Any]]).count - 1
  let count = (PlanLimits.maxFileBytes - 704 - 512 - base) / (entry + 512)
  for i in 0..<count {
    grants[try requireProfile(prefix + String(format: "%08d", i))] = "1"
  }
  let admitted: Void? = try? await t.store.setOwnProfiles(grants, activation: t.initial.token)
  try #require(admitted != nil)
  let remaining = PlanLimits.maxFileBytes - 704 - 512 * grants.count - (try t.root.read(t.record)).count
  #expect(remaining >= 0 && remaining < entry + 512)
  let session = try await t.store.activation()
  let attempt = try await t.start()
  let baseline = try? await t.store.failAttempt(attempt, session.token, t.account,
    PlanRejection(reason: "missing-field:artifacts.track", updateNeeded: true, backsOff: false))
  #expect(baseline == .applied)
  let result = try? await t.sync()
  #expect(result == .installed(t.fixture.version, activation: session.token))
  let closed = try? await t.store.clearActiveSession()
  #expect(closed != nil)
  #expect(try !t.root.exists(t.source))
  #expect(try !t.root.exists(t.receipt))
}

@Test func transientSignOutReadCannotPublishIntent() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let owner = try t.root.read(AccountLayout.sessionOwner())
  let record = try t.root.read(t.record)
  let unreadable = Mutex(true)
  t.root.probe.set { event in
    if event == .beforeRead(t.record), unreadable.withLock({ let old = $0; $0 = false; return old }) {
      throw StoreFailure.io("read")
    }
  }
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  t.root.probe.set(nil)
  #expect(!unreadable.withLock { $0 })
  #expect(try t.root.read(AccountLayout.sessionOwner()) == owner)
  #expect(try t.root.read(t.record) == record)
  #expect(try !t.root.exists(t.receipt))
  #expect(try await t.store.readPlan(for: t.account, activation: t.initial.token)?.plan.version == t.fixture.version)
}

@Test func replacementIntentSurvivesRetirement() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let replacement = try JSON.data(from: t.intent().object)
  t.root.probe.set { event in
    if event == .beforeRemove(t.receipt) { try t.root.write(replacement, to: t.receipt) }
  }
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  #expect((try? t.root.read(t.receipt)) == replacement)
}

@Test func interruptedRecoveryCanReplaceDamagedPredecessor() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  t.root.probe.set { event in
    if event == .beforeRename(t.record), try t.root.exists(t.pending) { throw StoreFailure.io("interruption") }
  }
  await #expect(throws: StoreFailure.self) { try await t.recover(t.store) }
  t.root.probe.set(nil)
  #expect(try t.root.exists(t.pending))
  #expect(try t.root.read(t.record) == Data("lost".utf8))
  let selected = t.other()
  let session = try? await selected.recoverActiveSession(account: t.account, profile: t.profile, revision: "1",
    verified: [t.profile: "1"], bindSeal: true)
  #expect(session?.accountID == t.account)
  #expect(try !t.root.exists(t.pending))
  #expect((try? t.read(t.record)["generation"] as? Int) == 2)
}

@Test func receiptAndJobMustAgreeOnGeneration() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.beforeRename(t.destination))
  try t.change(t.receipt) {
    $0["closedGeneration"] = 2
    $0["trash"] = "\(AccountLayout.encode(t.account.rawValue))-2"
  }
  let record = try t.root.read(t.record)
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect(try t.root.read(t.record) == record)
  #expect(try t.root.exists(t.source))
}

@Test func receiptBlocksAdmission() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try t.plantReceipt()
  #expect(try await t.store.admitSync() == .noSession)
}

@Test func receiptBlocksRelease() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  try t.plantReceipt()
  #expect(try await t.store.readPlan(for: t.account, activation: t.initial.token) == nil)
}

@Test func foreignBackoffCannotIncreaseCounter() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let attempt = try await t.start()
  let path = try t.outcome("backoff")
  let body: [String: Any] = ["account": t.account.rawValue, "profile": t.profile.rawValue,
    "installation": UUID().uuidString.lowercased(), "generation": 1, "revision": "1", "failureCount": 7]
  try t.root.write(JSON.data(from: body), to: path)
  _ = try await t.store.failAttempt(attempt, t.initial.token, t.account,
    PlanRejection(reason: "hash-mismatch:track", updateNeeded: true, backsOff: true))
  #expect(try t.read(path)["failureCount"] as? Int == 1)
}

@Test func parserIdentifiesExactRejectedFieldsBeforeRedaction() async throws {
  let t = try await Scenario()
  defer { t.close() }
  var object = try #require(JSONSerialization.jsonObject(with: t.fixture.manifest) as? [String: Any])
  let refs = try #require(object["artifacts"] as? [String: [String: Any]])
  var modified = refs
  modified["track"] = nil
  object["artifacts"] = modified
  #expect(throws: PlanRejection.missing("artifacts.track")) { try PlanManifestParser.parse(JSON.data(from: object)) }
  modified = refs
  modified["passes"]?["path"] = "../private"
  object["artifacts"] = modified
  #expect(throws: PlanRejection.unreadable("bad-artifact-path:passes")) { try PlanManifestParser.parse(JSON.data(from: object)) }
  modified = refs
  modified["Passes"] = modified.removeValue(forKey: "passes")
  object["artifacts"] = modified
  #expect(throws: PlanRejection.unreadable("alias:Passes")) { try PlanManifestParser.parse(JSON.data(from: object)) }
  let attempt = try await t.start()
  var artifacts = t.fixture.artifacts
  artifacts["v/\(t.fixture.version.rawValue)/track.json"] = try tamperedTrack()
  let effect = try await t.store.publish(attempt: attempt, activation: t.initial.token, account: t.account,
    profile: t.profile, revision: "1", manifestBytes: t.fixture.manifest, artifacts: artifacts, profileBody: t.fixture.profile)
  #expect(effect == .rejected(PlanRejection.unreadable("hash-mismatch:track")))
  await t.store.discardAttempt(account: t.account, attempt: attempt)
}

@Test func receiptWithoutSourceRetires() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try t.plantReceipt()
  try t.root.remove(t.source)
  let result = try? await t.activate(t.other())
  #expect(result?.accountID == t.account)
  #expect(try !t.root.exists(t.receipt))
  #expect(try t.read(t.record)["cleanup"] == nil)
}

@Test func receiptWithDifferentInstallationCannotResume() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.beforeRename(t.destination))
  try t.change(t.receipt) { $0["installation"] = UUID().uuidString.lowercased() }
  let prior = try t.root.read(t.record)
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect(try t.root.read(t.record) == prior)
  #expect(try t.root.exists(t.receipt))
}

@Test func staleClearAfterAnotherSelectionDoesNotRemoveAccount() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let other = t.other()
  try await other.setActiveSession(account: requireAccount("beta"), profile: t.profile, revision: "1")
  let prior = try t.root.read(t.plan)
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  #expect((try? t.root.read(t.plan)) == prior)
  #expect(try await other.activation().accountID == AccountID("beta"))
}

@Test func signOutRejectsFullGenerationWithoutWriting() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try setCounters(t, generation: Int.max, transition: 1)
  let current = t.other()
  let result = try? await t.activate(current)
  try #require(result?.accountID == t.account)
  let record = try t.root.read(t.record)
  await #expect(throws: StoreFailure.io("generation")) { try await current.clearActiveSession() }
  #expect(try t.root.read(t.record) == record)
  #expect(try !t.root.exists(t.receipt))
}

@Test func admissionRequiresCurrentSelection() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let other = t.other()
  try await other.setActiveSession(account: requireAccount("beta"), profile: t.profile, revision: "1")
  #expect(try await t.store.admitSync() == .noSession)
}

@Test func receiptBlocksGrant() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let before = try t.root.read(t.record)
  try t.plantReceipt()
  await #expect(throws: StoreFailure.self) { try await t.store.setOwnProfiles([:], activation: t.initial.token) }
  #expect(try t.root.read(t.record) == before)
}

@Test func grantReconciliationWaitsForPublicationRetirement() async throws {
  let t = try await Scenario()
  defer { t.close() }
  t.root.probe.set { if $0 == .beforeRemove(t.transition) { throw StoreFailure.io("retirement") } }
  await #expect(throws: StoreFailure.self) { try await t.sync() }
  let before = try t.root.read(t.record)
  #expect(try t.root.exists(t.transition))
  await #expect(throws: StoreFailure.io("retirement")) {
    try await t.store.setOwnProfiles([:], activation: t.initial.token)
  }
  #expect(try t.root.read(t.record) == before)
  #expect(try t.root.exists(t.transition))
  t.root.probe.set(nil)
  let removed: Void? = try? await t.store.setOwnProfiles([:], activation: t.initial.token)
  #expect(removed != nil)
  #expect(try !t.root.exists(t.transition))
  let later = t.other()
  let selection = try? await t.activate(later)
  #expect(selection != nil)
  #expect(try await later.activation().accountID == nil)
}

@Test func predecessorDigestCannotPermitCounterJump() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let before = try t.root.read(t.record)
  let installation = try t.intent().installation
  let wrong = String(repeating: "a", count: 64)
  let tuple = Data("1 6 \(installation) \(wrong) \(SHA256.hex(of: before))\n".utf8)
  try t.root.write(tuple, to: t.pending)
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect(try t.root.read(t.record) == before)
  #expect((try? t.root.read(t.pending)) == tuple)
}

@Test func predecessorRequiresExactDigest() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let before = try t.root.read(t.record)
  let installation = try t.intent().installation
  let wrong = String(repeating: "a", count: 64)
  let tuple = Data("1 2 \(installation) \(wrong) \(wrong)\n".utf8)
  try t.root.write(tuple, to: t.pending)
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect(try t.root.read(t.record) == before)
  #expect((try? t.root.read(t.pending)) == tuple)
}

@Test func lateFailureCannotWriteAcrossReinstallation() async throws {
  let t = try await Scenario()
  defer { t.close() }
  let attempt = try await t.start()
  let current = t.other()
  try await t.activate(current)
  try await current.clearActiveSession()
  try await t.activate(current)
  let prior = try t.root.read(t.record)
  let files = try t.root.children(t.source)
  let result = try? await t.store.failAttempt(attempt, t.initial.token, t.account,
    PlanRejection(reason: "hash-mismatch", updateNeeded: true, backsOff: true))
  #expect(result == .superseded)
  #expect(try t.root.children(t.source) == files)
  #expect(try t.root.read(t.record) == prior)
}

@Test func receiptPreventsLateBackoff() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let attempt = try await t.start()
  try t.plantReceipt()
  _ = try await t.store.failAttempt(attempt, t.initial.token, t.account,
    PlanRejection(reason: "network", updateNeeded: false, backsOff: true))
  #expect(try !t.root.exists(t.outcome("backoff")))
}

@Test func receiptPreventsLateDiagnostic() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let attempt = try await t.start()
  try t.plantReceipt()
  _ = try await t.store.failAttempt(attempt, t.initial.token, t.account,
    PlanRejection(reason: "hash-mismatch", updateNeeded: true, backsOff: false))
  #expect(try !t.root.exists(t.outcome("diagnostic")))
}

@Test func receiptPreventsLateBaseline() async throws {
  let t = try await Scenario(install: true)
  defer { t.close() }
  let attempt = try await t.start()
  let before = try t.root.read(t.record)
  try t.plantReceipt()
  _ = try await t.store.failAttempt(attempt, t.initial.token, t.account,
    PlanRejection(reason: "missing-field:artifacts.track", updateNeeded: true, backsOff: false))
  #expect(try t.root.read(t.record) == before)
}

@Test func markedRetryRefusesAnExistingEmptyDestination() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.beforeRename(t.destination))
  let marker = try t.root.read(t.source + "/.signout")
  try FileManager.default.createDirectory(at: t.root.fileURL(t.destination), withIntermediateDirectories: true)
  let attempted = Mutex(false)
  t.root.probe.set { event in
    if event == .beforeRename(t.destination) { attempted.withLock { $0 = true } }
  }
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  #expect(!attempted.withLock { $0 })
  #expect((try? t.root.read(t.source + "/.signout")) == marker)
  #expect(try t.root.children(t.destination).isEmpty)
}

@Test func conflictingIdentityPreventsSourceMove() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.beforeRename(t.destination))
  let before = try t.root.read(t.record)
  let marker = try t.root.read(t.source + "/.signout")
  try t.root.write(Data("wrong".utf8), to: AccountLayout.trashIdentity(t.trash))
  await #expect(throws: StoreFailure.self) { try await t.store.clearActiveSession() }
  #expect((try? t.root.read(t.source + "/.signout")) == marker)
  #expect(try !t.root.exists(t.destination))
  #expect(try t.root.read(t.record) == before)
}

@Test func conflictingIdentityPreventsRetirement() async throws {
  let t = try await Scenario()
  defer { t.close() }
  try await t.interruptClear(.beforeRemove(t.destination))
  let before = try t.root.read(t.record)
  let marker = try t.root.read(t.destination + "/.signout")
  try t.root.write(Data("wrong".utf8), to: AccountLayout.trashIdentity(t.trash))
  await #expect(throws: StoreFailure.self) { try await t.activate(t.other()) }
  #expect((try? t.root.read(t.destination + "/.signout")) == marker)
  #expect(try t.root.read(t.record) == before)
}
