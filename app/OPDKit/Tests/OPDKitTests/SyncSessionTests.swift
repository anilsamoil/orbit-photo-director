import Foundation
@testable import OPDKit
import Testing

@Test("a late sync for a switched-away account does not publish into the active session")
func lateSyncDoesNotPublishAfterAccountSwitch() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let other = try requireAccount("other")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let current = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let incoming = try publishedPlan(version: "20261203T130000Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  transport.load(current)
  let store = opened.store
  let engine = SyncEngine(store: store, transport: transport)
  try await store.setActiveSession(account: account, profile: alpha)
  _ = try await engine.sync(.foreground)

  transport.load(incoming)
  transport.beforeArtifact = {
    _ = try? await store.setActiveSession(account: other, profile: beta)
  }
  let switched = try await engine.sync(.connectivity)
  #expect(switched == .discardedStaleActivation)
  #expect(try await store.installedPlan(for: account)?.version == current.version)
  #expect(try await store.installedPlan(for: other) == nil)
  #expect(try await store.servingSnapshot() == nil)

  try await store.setActiveSession(account: account, profile: alpha)
  transport.load(incoming)
  transport.beforeArtifact = {
    _ = try? await store.setActiveSession(account: other, profile: beta)
    _ = try? await store.setActiveSession(account: account, profile: alpha)
  }
  let returned = try await engine.sync(.foreground)
  #expect(returned == .discardedStaleActivation)
  #expect(try await store.installedPlan(for: account)?.version == current.version)
  let serving = try #require(try await store.servingSnapshot())
  #expect(serving.accountID == account)
  #expect(serving.plan.version == current.version)
  if case .document(let document) = serving.profile {
    #expect(document.bytes == profileBody(["reef"]))
  } else {
    Issue.record("switch-back served a different profile copy")
  }
}

@Test("the active session serves only the selected profile and keeps the other profile's last copy")
func profileSwitchKeepsTheOutgoingCopyOutOfTheSession() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let alphaBody = profileBody(["reef"])
  let betaBody = profileBody(["dock"])
  let transport = FixtureTransport()
  transport.load(fixture, profile: alphaBody)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: alpha)
  _ = try await engine.sync(.foreground)
  try await opened.store.setActiveSession(account: account, profile: beta)
  transport.load(fixture, profile: betaBody)
  _ = try await engine.sync(.timer)
  let servingBeta = try #require(try await opened.store.servingSnapshot())
  #expect(servingBeta.profileID == beta)
  if case .document(let document) = servingBeta.profile {
    #expect(document.bytes == betaBody)
  } else {
    Issue.record("selected profile was missing")
  }
  if case .document(let saved) = try await opened.store.profile(account: account, profile: alpha) {
    #expect(saved.bytes == alphaBody)
  } else {
    Issue.record("outgoing profile copy was dropped")
  }
  try await opened.store.setActiveSession(account: account, profile: alpha)
  let servingAlpha = try #require(try await opened.store.servingSnapshot())
  if case .document(let document) = servingAlpha.profile {
    #expect(document.bytes == alphaBody)
  } else {
    Issue.record("offline switch did not restore the last alpha copy")
  }
}

@Test("a partial profile body and a failed profile read stay out of the active session")
func partialProfileDoesNotReplaceTheInstalledCopy() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  transport.load(current)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  transport.load(newer)
  transport.setProfile(.success(Data("not-json".utf8)))
  let rejected = try await engine.sync(.foreground)
  #expect(rejected == .rejected(reason: "unreadable-profile", updateNeeded: true))
  let serving = try #require(try await opened.store.servingSnapshot())
  #expect(serving.plan.version == current.version)
  if case .document(let document) = serving.profile {
    #expect(document.bytes == profileBody(["reef"]))
  } else {
    Issue.record("partial profile replaced the installed copy")
  }

  try await opened.store.setActiveSession(account: account, profile: profile)
  transport.setProfile(.failure(.unavailable))
  let failed = try await engine.sync(.connectivity)
  #expect(failed == .rejected(reason: "profile-unavailable", updateNeeded: false))
  #expect(try await opened.store.installedPlan(for: account)?.version == current.version)
  let fetches = transport.counts.manifest
  #expect(fetches == 3)
  let held = try await engine.sync(.timer)
  if case .backedOff = held {
  } else {
    Issue.record("profile failure did not back off")
  }
  #expect(transport.counts.manifest == fetches)
}

@Test("grant removal stops serving that profile's targets")
func grantRemovalRemovesTheProfileCopy() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  transport.load(current)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  transport.load(newer)
  transport.setProfile(.failure(.notFound))
  let outcome = try await engine.sync(.foreground)
  #expect(outcome == .installed(newer.version))
  let serving = try #require(try await opened.store.servingSnapshot())
  #expect(serving.plan.version == newer.version)
  #expect(serving.profile == .removed)
}

@Test("backoff grows and pauses an unauthorized account until it signs in again")
func backoffAndUnauthorizedPauseSkipTheTransport() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  transport.failManifest(.unavailable)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  var now = epoch
  for delay in [30, 60, 120, 240, 480, 900, 900] {
    let failed = try await engine.sync(.foreground)
    #expect(failed == .rejected(reason: "transport-unavailable", updateNeeded: false))
    let held = try await engine.sync(.timer)
    #expect(held == .backedOff(until: now.addingTimeInterval(TimeInterval(delay))))
    opened.clock.advance(by: TimeInterval(delay))
    now = now.addingTimeInterval(TimeInterval(delay))
  }
  #expect(transport.counts.manifest == 7)

  transport.failManifest(.unauthorized)
  let paused = try await engine.sync(.connectivity)
  #expect(paused == .pausedUnauthorized)
  let again = try await engine.sync(.backgroundRefresh)
  #expect(again == .pausedUnauthorized)
  #expect(transport.counts.manifest == 8)
  try await opened.store.setActiveSession(account: account, profile: profile)
  transport.load(fixture)
  let installed = try await engine.sync(.foreground)
  #expect(installed == .installed(fixture.version))
}

@Test("sync defers before first unlock and does nothing without a session")
func syncDefersWithoutStorageOrASession() async throws {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("opd-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: url) }
  let root = try DirectoryFileRoot(root: url, protectedStorageAvailable: false)
  let sentinel = url.appendingPathComponent("accounts/acct/staging/partial/manifest.json")
  try FileManager.default.createDirectory(at: sentinel.deletingLastPathComponent(), withIntermediateDirectories: true)
  try Data("keep".utf8).write(to: sentinel)
  let clock = ManualClock(epoch)
  let store = PlanStore(root: root, clock: clock)
  let transport = FixtureTransport()
  let engine = SyncEngine(store: store, transport: transport)
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await store.setActiveSession(account: account, profile: profile)
  #expect(try await engine.sync(.backgroundRefresh) == .deferredStorage)
  #expect(transport.counts.manifest == 0)
  #expect(try Data(contentsOf: sentinel) == Data("keep".utf8))

  let signedOut = try OpenedStore.make()
  defer { signedOut.close() }
  let idle = FixtureTransport()
  let idleEngine = SyncEngine(store: signedOut.store, transport: idle)
  #expect(try await idleEngine.sync(.foreground) == .noActiveSession)
  #expect(idle.counts.manifest == 0)
}
