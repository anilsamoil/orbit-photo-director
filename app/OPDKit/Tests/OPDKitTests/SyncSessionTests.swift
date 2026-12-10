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
  await transport.prepare(current, account: account, profile: alpha)
  let store = opened.store
  let engine = SyncEngine(store: store, transport: transport)
  try await store.setActiveSession(account: account, profile: alpha, revision: "1")
  _ = try await engine.sync(.foreground)

  await transport.prepare(incoming, account: account, profile: alpha)
  let admitted = try await store.activation().token
  await transport.setBeforeProfile {
    _ = try? await store.setActiveSession(account: other, profile: beta, revision: "1")
  }
  let switched = try await engine.sync(.connectivity)
  #expect(switched == .discardedStaleActivation(activation: admitted))
  #expect(try await store.readPlan(for: other, activation: try await store.activation().token)?.plan == nil)
  #expect(try await store.servingSnapshot(activation: try await store.activation().token) == nil)

  try await store.setActiveSession(account: account, profile: alpha, revision: "1")
  #expect(try await store.readPlan(for: account, activation: try await store.activation().token)?.plan.version == current.version)
  await transport.prepare(incoming, account: account, profile: alpha)
  let returnedToken = try await store.activation().token
  await transport.setBeforeProfile {
    _ = try? await store.setActiveSession(account: other, profile: beta, revision: "1")
    _ = try? await store.setActiveSession(account: account, profile: alpha, revision: "1")
  }
  let returned = try await engine.sync(.foreground)
  #expect(returned == .discardedStaleActivation(activation: returnedToken))
  #expect(try await store.readPlan(for: account, activation: try await store.activation().token)?.plan.version == current.version)
  let serving = try #require(try await store.servingSnapshot(activation: try await store.activation().token))
  #expect(serving.accountID == account)
  #expect(serving.plan.version == current.version)
  if case .document(let document) = serving.profile {
    #expect(document.bytes == profileBody(["reef"]))
  } else {
    Issue.record("switch-back served a different profile copy")
  }
}

@Test("a different profile document at the same version is served and the account floor stays")
func profileSwitchKeepsTheOutgoingCopyOutOfTheSession() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let alphaBody = profileBody(["reef"])
  let betaBody = profileBody(["dock"], profile: "beta")
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: alpha, body: alphaBody, grants: [alpha, beta])
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  _ = try await engine.sync(.foreground)
  try await opened.store.setActiveSession(account: account, profile: beta, revision: "1")
  await transport.prepare(fixture, account: account, profile: beta, body: betaBody, grants: [alpha, beta])
  #expect(try await engine.sync(.timer) == .installed(fixture.version, activation: try await opened.store.activation().token))
  let servingBetaNow = try #require(try await opened.store.servingSnapshot(activation: try await opened.store.activation().token))
  #expect(servingBetaNow.profileID == beta)
  if case .document(let document) = servingBetaNow.profile {
    #expect(document.bytes == betaBody)
  } else {
    Issue.record("the beta targets were not served")
  }
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == fixture.version)
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  await transport.prepare(fixture, account: account, profile: alpha, body: alphaBody)
  #expect(try await engine.sync(.foreground) == .installed(fixture.version, activation: try await opened.store.activation().token))
  if case .document(let document) = try await opened.store.profile(account: account, profile: alpha, activation: try await opened.store.activation().token) {
    #expect(document.bytes == alphaBody)
  } else {
    Issue.record("switching back did not install the alpha targets")
  }
  let newer = try publishedPlan(version: "20261203T120100Z", profile: betaBody)
  try await opened.store.setActiveSession(account: account, profile: beta, revision: "1")
  await transport.prepare(newer, account: account, profile: beta, body: betaBody, grants: [alpha, beta])
  #expect(try await engine.sync(.foreground) == .installed(newer.version, activation: try await opened.store.activation().token))
  let servingBeta = try #require(try await opened.store.servingSnapshot(activation: try await opened.store.activation().token))
  #expect(servingBeta.profileID == beta)
  if case .document(let document) = servingBeta.profile {
    #expect(document.bytes == betaBody)
  } else {
    Issue.record("selected profile was missing")
  }
  #expect(try await opened.store.profile(account: account, profile: alpha, activation: try await opened.store.activation().token) == .notInstalled)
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
  await transport.prepare(current, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(newer, account: account, profile: profile)
  await transport.setProfile(.success(Data("not-json".utf8)), account: account, profile: profile)
  let rejected = try await engine.sync(.foreground)
  #expect(rejected == .rejected(reason: "unreadable-profile", updateNeeded: true, activation: try await opened.store.activation().token))
  let serving = try #require(try await opened.store.servingSnapshot(activation: try await opened.store.activation().token))
  #expect(serving.plan.version == current.version)
  if case .document(let document) = serving.profile {
    #expect(document.bytes == profileBody(["reef"]))
  } else {
    Issue.record("partial profile replaced the installed copy")
  }

  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.setProfile(.failure(.unavailable), account: account, profile: profile)
  let failed = try await engine.sync(.connectivity)
  #expect(failed == .rejected(reason: "profile-unavailable", updateNeeded: false, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == current.version)
  let fetches = (await transport.counts()).manifest
  #expect(fetches == 3)
  let held = try await engine.sync(.timer)
  if case .backedOff(_, activation: let token) = held {
    let current = try await opened.store.activation().token
    #expect(token == current)
  } else {
    Issue.record("profile failure did not back off")
  }
  #expect((await transport.counts()).manifest == fetches)
}

@Test("an ambiguous profile 404 does not remove the installed targets")
func ambiguousProfileNotFoundKeepsTheInstalledCopy() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(current, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  await transport.prepare(newer, account: account, profile: profile)
  await transport.setProfile(.failure(.notFound), account: account, profile: profile)
  let outcome = try await engine.sync(.foreground)
  #expect(outcome == .rejected(reason: "ambiguous-profile", updateNeeded: false, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == current.version)
  if case .document(let document) = try await opened.store.profile(account: account, profile: profile, activation: try await opened.store.activation().token) {
    #expect(document.bytes == profileBody(["reef"]))
  } else {
    Issue.record("ambiguous 404 removed the profile")
  }
}

@Test("backoff grows and pauses an unauthorized account until it signs in again")
func backoffAndUnauthorizedPauseSkipTheTransport() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  await transport.failManifest(.unavailable)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  var now = epoch
  for delay in [30, 60, 120, 240, 480, 900, 900] {
    let failed = try await engine.sync(.foreground)
    #expect(failed == .rejected(reason: "transport-unavailable", updateNeeded: false, activation: try await opened.store.activation().token))
    let held = try await engine.sync(.timer)
    #expect(held == .backedOff(until: now.addingTimeInterval(TimeInterval(delay)), activation: try await opened.store.activation().token))
    opened.clock.advance(by: TimeInterval(delay))
    now = now.addingTimeInterval(TimeInterval(delay))
  }
  #expect((await transport.counts()).manifest == 7)

  await transport.failManifest(.unauthorized)
  let paused = try await engine.sync(.connectivity)
  #expect(paused == .pausedUnauthorized(activation: try await opened.store.activation().token))
  let again = try await engine.sync(.backgroundRefresh)
  #expect(again == .pausedUnauthorized(activation: try await opened.store.activation().token))
  #expect(await opened.store.currentAttempt(for: account) == nil)
  #expect((await transport.counts()).manifest == 8)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.prepare(fixture, account: account, profile: profile)
  let installed = try await engine.sync(.foreground)
  #expect(installed == .installed(fixture.version, activation: try await opened.store.activation().token))
}

@Test("locked storage defers sync and leaves an unrelated file in place")
func syncDefersWithoutStorageOrASession() async throws {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("opd-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: url) }
  let gate = StorageGate(false)
  let root = DirectoryFileRoot(root: url, availability: gate)
  let sentinel = url.appendingPathComponent("accounts/acct/staging/partial/manifest.json")
  try FileManager.default.createDirectory(at: sentinel.deletingLastPathComponent(), withIntermediateDirectories: true)
  try Data("keep".utf8).write(to: sentinel)
  let clock = ManualClock(epoch)
  let store = PlanStore(root: root, clock: clock)
  let transport = FixtureTransport()
  let engine = SyncEngine(store: store, transport: transport)
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  await #expect(throws: StoreFailure.storageUnavailable) {
    try await store.setActiveSession(account: account, profile: profile, revision: "1")
  }
  #expect(try await engine.sync(.backgroundRefresh) == .deferredStorage)
  #expect((await transport.counts()).manifest == 0)
  #expect(try Data(contentsOf: sentinel) == Data("keep".utf8))
  #expect(!FileManager.default.fileExists(atPath: url.appendingPathComponent("session.json").path))
  gate.set(true)
  try await store.setActiveSession(account: account, profile: profile, revision: "1")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  await transport.prepare(fixture, account: account, profile: profile)
  #expect(try await engine.sync(.foreground) == .installed(fixture.version, activation: try await store.activation().token))

  let signedOut = try OpenedStore.make()
  defer { signedOut.close() }
  let idle = FixtureTransport()
  let idleEngine = SyncEngine(store: signedOut.store, transport: idle)
  #expect(try await idleEngine.sync(.foreground) == .noActiveSession)
  #expect((await idle.counts()).manifest == 0)
}
