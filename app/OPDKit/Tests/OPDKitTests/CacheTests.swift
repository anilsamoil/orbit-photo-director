import Foundation
@testable import OPDKit
import Testing

@Test("a damaged plan file serves the baseline and refuses the next download")
func damagedPlanFileIsReplacedByTheNextVerifiedDownload() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let third = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["pier"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.prepare(first, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  try Data("broken".utf8).write(to: opened.url.appendingPathComponent(AccountLayout.planFile(account)))
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.artifacts["track"] == nil)
  let damaged = try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account)))
  await transport.prepare(third, account: account, profile: profile)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  let resumed = SyncEngine(store: reopened, transport: transport)
  #expect(try await resumed.sync(.foreground) == .rejected(reason: "invalid-plan", updateNeeded: true, activation: try await reopened.activation().token))
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token) == nil)
  #expect(try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account))) == damaged)
}

@Test("a missing plan file accepts the next response and a damaged file refuses it")
func absentAndDamagedCommitsStayDistinct() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan == nil)
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.prepare(first, account: account, profile: profile)
  #expect(try await engine.sync(.foreground) == .installed(first.version, activation: try await opened.store.activation().token))
  let second = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["pier"]))
  await transport.prepare(second, account: account, profile: profile)
  #expect(try await engine.sync(.timer) == .installed(second.version, activation: try await opened.store.activation().token))

  let commit = opened.url.appendingPathComponent(AccountLayout.planFile(account))
  try Data("not-json".utf8).write(to: commit)
  let broken = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await broken.readPlan(for: account, activation: try await broken.activation().token)?.plan == nil)
  #expect(try await broken.versionFloor(for: account, activation: try await broken.activation().token) == nil)
  let server = try publishedPlan(version: "20261203T120300Z", profile: profileBody(["bay"]))
  await transport.prepare(server, account: account, profile: profile)
  try await broken.setActiveSession(account: account, profile: profile, revision: "1")
  let repaired = SyncEngine(store: broken, transport: transport)
  #expect(try await repaired.sync(.foreground) == .rejected(reason: "invalid-plan", updateNeeded: true, activation: try await broken.activation().token))
  #expect(try Data(contentsOf: commit) == Data("not-json".utf8))

  try Data(#"{"seq":1}"#.utf8).write(to: commit)
  let partial = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await partial.readPlan(for: account, activation: try await partial.activation().token)?.plan == nil)
  #expect(try await partial.versionFloor(for: account, activation: try await partial.activation().token) == nil)
  let older = try publishedPlan(version: "20261203T110000Z", profile: profileBody(["dock"]))
  await transport.prepare(older, account: account, profile: profile)
  try await partial.setActiveSession(account: account, profile: profile, revision: "1")
  let held = SyncEngine(store: partial, transport: transport)
  #expect(try await held.sync(.timer) == .rejected(reason: "invalid-plan", updateNeeded: true, activation: try await partial.activation().token))
  #expect(try Data(contentsOf: commit) == Data(#"{"seq":1}"#.utf8))
}

@Test("artifact paths that differ only by case are one path")
func caseInsensitivePathsAreDuplicates() throws {
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let text = String(decoding: fixture.manifest, as: UTF8.self)
  let shared = text.replacingOccurrences(
    of: "v\\/\(fixture.version.rawValue)\\/tracked.json",
    with: "v\\/\(fixture.version.rawValue)\\/Status.json"
  )
  do {
    _ = try PlanManifestParser.parse(Data(shared.utf8))
    Issue.record("a case-aliased path was accepted")
  } catch let rejection as PlanRejection {
    #expect(rejection.reason == "duplicate-key")
  }
}

@Test("a damaged plan file serves the baseline on the next read")
func liveSnapshotStaysStableAcrossADamagedFile() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.prepare(first, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let plan = try #require(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan)
  #expect(plan.version == second.version)
  if case .document(let document) = try await opened.store.profile(account: account, profile: profile, activation: try await opened.store.activation().token) {
    #expect(document.bytes == profileBody(["dock"]))
  } else {
    Issue.record("the snapshot profile was not the installed plan")
  }
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.artifacts["track"] == knownTrack)
  corruptTrack(in: opened.url, account: account, version: second.version.rawValue)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.artifacts["track"] == nil)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
  #expect(try await reopened.profile(account: account, profile: profile, activation: try await reopened.activation().token) == .notInstalled)
}

@Test("tampering with the temp file is rejected and the previous plan stays")
func stagedSealBytesAreReadBackBeforeInstall() async throws {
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
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.prepare(first, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  await opened.store.setAfterSeal { temp in
    try? Data("tampered".utf8).write(to: opened.url.appendingPathComponent(temp))
  }
  #expect(try await engine.sync(.foreground) == .rejected(reason: "hash-mismatch:plan", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == first.version)
  await opened.store.setAfterSeal(nil)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await engine.sync(.timer) == .installed(second.version, activation: try await opened.store.activation().token))
}

@Test("a revision change during sync discards that attempt and serves no plan")
func ownProfileRevisionIsAReadFence() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.prepare(fixture, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let file = profileFile(opened.url, account: account, profile: profile.rawValue)
  opened.root.probe.set { event in
    if case .beforeRemove(let path) = event, path.hasSuffix(".json"), path.contains("/profile/") {
      throw StoreFailure.io("cleanup")
    }
  }
  await transport.armManifestHold()
  let attempt = Task { try await engine.sync(.timer) }
  while await !transport.isManifestHeld() { await Task.yield() }
  let admitted = try await opened.store.activation().token
  try await opened.store.setOwnProfiles([profile: "2"], activation: admitted)
  await transport.releaseManifest()
  #expect(try await attempt.value == .discardedStaleActivation(activation: admitted))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan == nil)
  #expect(try await opened.store.profile(account: account, profile: profile, activation: try await opened.store.activation().token) == .notInstalled)
  _ = file
}

@Test("sign-out discards an in-flight sync and a reopened store stays signed out")
func signOutCancelsBeforeIOAndIgnoresAStaleMarker() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.prepare(fixture, account: account, profile: profile)
  await transport.armManifestHold()
  let attempt = Task { try await engine.sync(.foreground) }
  while await !transport.isManifestHeld() { await Task.yield() }
  let admitted = try await opened.store.activation().token
  try await opened.store.clearActiveSession()
  await transport.releaseManifest()
  #expect(try await attempt.value == .discardedStaleActivation(activation: admitted))
  #expect(try await opened.store.activation().accountID == nil)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan == nil)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.activation().accountID == nil)
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)) == false)
  if try opened.root.exists(AccountLayout.trashDirectory) {
    #expect(try opened.root.children(AccountLayout.trashDirectory).isEmpty)
  }
}

@Test("a rename fault keeps the previous plan and a directory-sync fault leaves the new plan")
func commitRenameAndDirectorySyncRestartSeparately() async throws {
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  for (label, eventName) in [("rename", "before"), ("fsync", "synced")] {
    let opened = try OpenedStore.make()
    defer {
      opened.root.probe.set(nil)
      opened.close()
    }
    let transport = FixtureTransport()
    let engine = SyncEngine(store: opened.store, transport: transport)
    try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
    await transport.prepare(older, account: account, profile: profile)
    _ = try await engine.sync(.foreground)
    await transport.prepare(newer, account: account, profile: profile)
    opened.root.probe.set { event in
      switch (eventName, event) {
      case ("before", .beforeRename(let path)) where path.hasSuffix("/plan.bin"):
        throw InstallInterruption()
      case ("synced", .beforeDirectorySync(let path)) where path.hasSuffix("/plan.bin"):
        throw InstallInterruption()
      default:
        break
      }
    }
    do { _ = try await engine.sync(.foreground) }
    catch is InstallInterruption {}
    let reopened = PlanStore(root: opened.root, clock: opened.clock)
    try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
    let version = try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan.version
    if label == "rename" {
      #expect(version == older.version)
    } else {
      #expect(version == newer.version)
    }
  }
}

@Test("a case alias and a flat profile key are rejected before they replace the plan")
func caseAliasAndFlatProfileKeyAreRejected() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.prepare(current, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let alias = String(decoding: current.manifest, as: UTF8.self).replacingOccurrences(of: "\"passes\":", with: "\"Passes\":")
  await transport.prepare(fixture(current, manifest: Data(alias.utf8)), account: account, profile: profile)
  #expect(try await engine.sync(.timer) == .rejected(reason: "alias:Passes", updateNeeded: true, activation: try await opened.store.activation().token))
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let flat = String(decoding: current.manifest, as: UTF8.self).replacingOccurrences(of: "\"tracked\":", with: "\"profiles/alpha/tracked\":")
  await transport.prepare(fixture(current, manifest: Data(flat.utf8)), account: account, profile: profile)
  let rejected = try await engine.sync(.foreground)
  #expect(rejected == .rejected(reason: "private-profile", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == current.version)
}

@Test("an oversized manifest is rejected before any artifact download")
func oversizedManifestDoesNotDownload() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  await transport.prepare(current, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let text = String(decoding: current.manifest, as: UTF8.self)
  let huge = text.replacingOccurrences(of: "\"passes\":{\"bytes\":2", with: "\"passes\":{\"bytes\":8388609")
  await transport.prepare(fixture(current, manifest: Data(huge.utf8)), account: account, profile: profile)
  let before = await transport.counts().artifact
  #expect(try await engine.sync(.timer) == .rejected(reason: "unreadable-manifest", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(await transport.counts().artifact == before)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == current.version)
}

private func fixture(_ base: PublishedFixture, manifest: Data) -> PublishedFixture {
  PublishedFixture(version: base.version, manifest: manifest, artifacts: base.artifacts, paths: base.paths, profile: base.profile)
}

private func profileFile(_ root: URL, account: AccountID, profile: String) -> URL {
  _ = profile
  return root.appendingPathComponent(AccountLayout.planFile(account))
}
