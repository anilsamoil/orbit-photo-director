import Foundation
import Synchronization
@testable import OPDKit
import Testing

@Test("a removed profile stays unreadable after a later damaged file")
func revokedProfileIsNotReadable() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let original = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let removed = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  let later = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(original, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(removed, account: account, profile: profile, grants: [])
  #expect(try await engine.sync(.foreground) == .installed(removed.version, activation: try await opened.store.activation().token))
  if case .document(let document) = try await opened.store.profile(account: account, profile: profile, activation: try await opened.store.activation().token) {
    #expect(document.bytes == profileBody(["reef"]))
  } else {
    Issue.record("the account profile was dropped without a grant record")
  }
  await transport.prepare(later, account: account, profile: profile, grants: [])
  #expect(try await engine.sync(.timer) == .installed(later.version, activation: try await opened.store.activation().token))
  corruptManifest(in: opened.url, account: account, version: later.version.rawValue)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
  #expect(try await reopened.profile(account: account, profile: profile, activation: try await reopened.activation().token) == .notInstalled)
}

@Test("an older attempt cannot publish after a newer attempt of the same activation and slug")
func overlappingAttemptsKeepTheLaterProfile() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["old"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile, body: profileBody(["old"]))
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.armProfileHold()
  let first = Task { try await engine.sync(.foreground) }
  while await !transport.isProfileHeld() { await Task.yield() }
  await transport.prepare(fixture, account: account, profile: profile, body: profileBody(["new"]))
  let second = try await engine.sync(.timer)
  await transport.releaseProfile()
  let firstOutcome = try await first.value
  #expect(second == .installed(fixture.version, activation: try await opened.store.activation().token))
  #expect(firstOutcome == .discardedStaleActivation(activation: try await opened.store.activation().token))
  if case .document(let document) = try await opened.store.servingSnapshot(activation: try await opened.store.activation().token)?.profile {
    #expect(document.bytes == profileBody(["new"]))
  } else {
    Issue.record("the earlier attempt published its targets")
  }
}

@Test("a damaged plan file does not wipe the other account")
func badCurrentPointerStaysInsideOneAccount() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let first = try requireAccount("acct")
  let second = try requireAccount("other")
  let profile = try requireProfile("alpha")
  let planA = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let planB = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: first, profile: profile, revision: "1")
  await transport.prepare(planA, account: first, profile: profile)
  _ = try await engine.sync(.foreground)
  try await opened.store.setActiveSession(account: second, profile: profile, revision: "1")
  await transport.prepare(planB, account: second, profile: profile)
  _ = try await engine.sync(.foreground)
  let planFile = opened.url.appendingPathComponent(AccountLayout.planFile(first))
  try Data(#"{"slots":[]}"#.utf8).write(to: planFile)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: first, profile: profile, revision: "1")
  #expect(try await reopened.readPlan(for: first, activation: try await reopened.activation().token)?.plan == nil)
  try await reopened.setActiveSession(account: second, profile: profile, revision: "1")
  #expect(try await reopened.readPlan(for: second, activation: try await reopened.activation().token)?.plan.version == planB.version)
  #expect(try installedPlanVersions(url: opened.url, account: first) == [])
  #expect(try installedPlanVersions(url: opened.url, account: second) == [planB.version.rawValue])
}

@Test("a crash at each plan write step leaves one verified plan file")
func crashAtEachPlanWriteStepLeavesOneVerifiedPlan() async throws {
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let steps = ["temp-write", "fsync", "rename", "dir-fsync"]
  for label in steps {
    let opened = try OpenedStore.make()
    defer {
      opened.root.probe.set(nil)
      opened.close()
    }
    let transport = FixtureTransport()
    await transport.prepare(older, account: account, profile: profile)
    let engine = SyncEngine(store: opened.store, transport: transport)
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
    _ = try await engine.sync(.foreground)
    await transport.prepare(newer, account: account, profile: profile)
    let faultFired = Mutex(false)
    opened.root.probe.set { event in
      let hit: Bool
      switch (label, event) {
      case ("temp-write", .bytes(let path)):
        hit = path.hasSuffix(".tmp") && AccountLayout.isHiddenTemp(String(path.split(separator: "/").last ?? ""))
      case ("fsync", .syncedFile(let path)):
        hit = path.hasSuffix(".tmp") && AccountLayout.isHiddenTemp(String(path.split(separator: "/").last ?? ""))
      case ("rename", .beforeRename(let path)):
        hit = path.hasSuffix("/plan.bin")
      case ("dir-fsync", .beforeDirectorySync(let path)):
        hit = path.hasSuffix("/plan.bin")
      default:
        hit = false
      }
      if hit {
        faultFired.withLock { $0 = true }
        throw InstallInterruption()
      }
    }
    var interrupted = false
    do {
      _ = try await engine.sync(.foreground)
    } catch is InstallInterruption {
      interrupted = true
    }
    #expect(interrupted, "publish continued after \(label)")
    #expect(faultFired.withLock { $0 }, "fault did not fire for \(label)")
    opened.root.probe.set(nil)
    let expected = label == "dir-fsync" ? newer.version : older.version
    #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == expected, "live after \(label)")
    let reopened = PlanStore(root: opened.root, clock: opened.clock)
    try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
    #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan.version == expected, "current after \(label)")
  }
}

@Test("a delayed 401 after switching away and back does not pause the new activation")
func delayedUnauthorizedAfterSwitchDoesNotPause() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let other = try requireAccount("other")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: alpha)
  let store = opened.store
  let engine = SyncEngine(store: store, transport: transport)
  try await store.setActiveSession(account: account, profile: alpha, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.armManifestHold()
  let attempt = Task { try await engine.sync(.connectivity) }
  while await !transport.isManifestHeld() { await Task.yield() }
  let inFlight = await store.currentAttempt(for: account)
  let admitted = try await store.activation().token
  try await store.setActiveSession(account: other, profile: beta, revision: "1")
  try await store.setActiveSession(account: account, profile: alpha, revision: "1")
  #expect(await store.currentAttempt(for: account)?.raw == inFlight?.raw)
  #expect(await store.currentAttempt(for: account)?.id == inFlight?.id)
  #expect(try await store.activation().token != admitted)
  await transport.failManifest(.unauthorized)
  await transport.releaseManifest()
  #expect(try await attempt.value == .discardedStaleActivation(activation: admitted))
  await transport.prepare(fixture, account: account, profile: alpha)
  #expect(try await engine.sync(.foreground) == .unchanged(fixture.version, activation: try await opened.store.activation().token))
}

@Test("a hash mismatch and a tampered temp stay off the plan, and a damaged file stays in place")
func digestMismatchAndTamperingStayOutOfCurrent() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let bad = try tamperedTrack()
  #expect(bad.count == knownTrack.count)
  var newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  newer.artifacts["v/\(newer.version.rawValue)/track.json"] = bad
  let transport = FixtureTransport()
  await transport.prepare(older, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(newer, account: account, profile: profile)
  var interrupted = false
  var outcome: SyncOutcome?
  do {
    outcome = try await engine.sync(.foreground)
  } catch is InstallInterruption {
    interrupted = true
  }
  #expect(!interrupted)
  #expect(outcome == .rejected(reason: "hash-mismatch:track", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == older.version)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let clean = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  await transport.prepare(clean, account: account, profile: profile)
  let replacement = try tamperedTrack()
  #expect(replacement.count == knownTrack.count)
  await opened.store.setAfterSeal { staging in
    try? opened.root.write(replacement, to: staging)
  }
  #expect(try await engine.sync(.timer) == .rejected(reason: "hash-mismatch:plan", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == older.version)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await opened.store.setAfterSeal(nil)
  #expect(try await engine.sync(.foreground) == .installed(clean.version, activation: try await opened.store.activation().token))
  corruptTrack(in: opened.url, account: account, version: clean.version.rawValue)
  let damaged = try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account)))
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.artifacts["track"] == nil)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
  #expect(try await reopened.versionFloor(for: account, activation: try await reopened.activation().token) == nil)
  let again = SyncEngine(store: reopened, transport: transport)
  await transport.prepare(clean, account: account, profile: profile)
  #expect(try await again.sync(.foreground) == .rejected(reason: "invalid-plan", updateNeeded: true, activation: try await reopened.activation().token))
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token) == nil)
  #expect(try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account))) == damaged)
}

@Test("the same plan version serves the refreshed removed-curated list and keeps the account floor")
func unchangedSlugInstallsTheNewRemovedCuratedList() async throws {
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
  let original = profileBody(["reef"])
  let refreshed = profileBody(["dock"], removed: ["hidden"], updatedAt: "2026-12-03T01:02:03.456Z")
  let originalDocument = try ProfileDocumentParser.parse(original, profile: profile)
  await transport.prepare(fixture, account: account, profile: profile, body: refreshed)
  #expect(try await engine.sync(.timer) == .installed(fixture.version, activation: try await opened.store.activation().token))
  if case .document(let document) = try await opened.store.servingSnapshot(activation: try await opened.store.activation().token)?.profile {
    #expect(document.bytes == refreshed)
    #expect(document.removedCuratedIDs == ["hidden"])
    #expect(document.removedCuratedUpdatedAt == "2026-12-03T01:02:03.456Z")
    #expect(document.removedCuratedIDs != originalDocument.removedCuratedIDs)
    #expect(document.bytes != original)
  } else {
    Issue.record("refreshed removed-curated state was not served")
  }
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == fixture.version)
  let newer = try publishedPlan(version: "20261203T120100Z", profile: refreshed)
  await transport.prepare(newer, account: account, profile: profile, body: refreshed)
  #expect(try await engine.sync(.foreground) == .installed(newer.version, activation: try await opened.store.activation().token))
  if case .document(let document) = try await opened.store.servingSnapshot(activation: try await opened.store.activation().token)?.profile {
    #expect(document.bytes == refreshed)
    #expect(document.removedCuratedIDs == ["hidden"])
    #expect(document.removedCuratedUpdatedAt == "2026-12-03T01:02:03.456Z")
    #expect(document.removedCuratedIDs != originalDocument.removedCuratedIDs)
    #expect(document.removedCuratedUpdatedAt != originalDocument.removedCuratedUpdatedAt)
    #expect(document.bytes != originalDocument.bytes)
  } else {
    Issue.record("removed-curated refresh was not served")
  }
  corruptManifest(in: opened.url, account: account, version: fixture.version.rawValue, newest: true)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
  #expect(try await reopened.profile(account: account, profile: profile, activation: try await reopened.activation().token) == .notInstalled)
}

@Test("writes do not follow a symlink out of the account directory")
func symlinkIsNotFollowed() throws {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("opd-link-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: url) }
  let root = DirectoryFileRoot(root: url, availability: StorageGate(true))
  try root.write(Data("safe".utf8), to: "accounts/aa/note")
  let outside = url.appendingPathComponent("outside")
  try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
  let link = url.appendingPathComponent("accounts/aa")
  try FileManager.default.removeItem(at: link)
  try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
  #expect(throws: StoreFailure.self) {
    try root.write(Data("pwned".utf8), to: "accounts/aa/note")
  }
  #expect(!FileManager.default.fileExists(atPath: outside.appendingPathComponent("note").path))
}

func corruptManifest(in root: URL, account: AccountID, version: String, newest: Bool = false) {
  _ = version
  _ = newest
  let plan = root.appendingPathComponent(AccountLayout.planFile(account))
  try? Data("{".utf8).write(to: plan)
}

func corruptTrack(in root: URL, account: AccountID, version: String) {
  _ = version
  let plan = root.appendingPathComponent(AccountLayout.planFile(account))
  guard var data = try? Data(contentsOf: plan), !data.isEmpty else { return }
  data[data.count - 1] ^= 0xff
  try? data.write(to: plan)
}

