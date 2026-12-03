import Foundation
@testable import OPDKit
import Testing

@Test("a missing seal serves the previous plan and a later publish keeps that copy")
func missingSealFallsBackWithoutDeletingTheLastGoodCopy() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let third = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["pier"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  await transport.prepare(first, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let generations = opened.url.appendingPathComponent(AccountLayout.generations(account))
  for name in try FileManager.default.contentsOfDirectory(atPath: generations.path) {
    let manifestURL = generations.appendingPathComponent(name).appendingPathComponent("manifest.json")
    let manifest = try JSONSerialization.jsonObject(with: Data(contentsOf: manifestURL)) as? [String: Any]
    guard manifest?["version"] as? String == second.version.rawValue else { continue }
    try FileManager.default.removeItem(at: generations.appendingPathComponent(name).appendingPathComponent("sealed.json"))
  }
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.installedPlan(for: account) == nil)
  await #expect(throws: StoreFailure.noPlan) {
    _ = try await reopened.artifactBytes(account: account, named: "track")
  }
  await transport.prepare(third, account: account, profile: profile)
  let resumed = SyncEngine(store: reopened, transport: transport)
  #expect(try await resumed.sync(.foreground) == .installed(third.version, activation: 1))
  #expect(try await reopened.installedPlan(for: account)?.version == third.version)
}

@Test("an absent commit is not a damaged commit")
func absentAndDamagedCommitsStayDistinct() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  #expect(try await opened.store.versionFloor(for: account) == nil)
  #expect(try await opened.store.installedPlan(for: account) == nil)
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  await transport.prepare(first, account: account, profile: profile)
  #expect(try await engine.sync(.foreground) == .installed(first.version, activation: 1))
  let second = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["pier"]))
  await transport.prepare(second, account: account, profile: profile)
  #expect(try await engine.sync(.timer) == .installed(second.version, activation: 1))

  let commit = opened.url.appendingPathComponent(AccountLayout.commitFile(account))
  try Data("not-json".utf8).write(to: commit)
  let broken = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await broken.installedPlan(for: account) == nil)
  #expect(try await broken.versionFloor(for: account) == nil)
  let server = try publishedPlan(version: "20261203T120300Z", profile: profileBody(["bay"]))
  await transport.prepare(server, account: account, profile: profile)
  let repaired = SyncEngine(store: broken, transport: transport)
  #expect(try await repaired.sync(.foreground) == .installed(server.version, activation: 1))

  try Data(#"{"seq":1}"#.utf8).write(to: commit)
  let partial = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await partial.installedPlan(for: account) == nil)
  #expect(try await partial.versionFloor(for: account) == nil)
  let older = try publishedPlan(version: "20261203T110000Z", profile: profileBody(["dock"]))
  await transport.prepare(older, account: account, profile: profile)
  let held = SyncEngine(store: partial, transport: transport)
  #expect(try await held.sync(.timer) == .installed(older.version, activation: 1))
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

@Test("reads share one snapshot and a bad hash serves no other generation")
func mixedGenerationReadsAreImpossible() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  await transport.prepare(first, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let plan = try #require(try await opened.store.installedPlan(for: account))
  #expect(plan.version == second.version)
  if case .document(let document) = try await opened.store.profile(account: account, profile: profile) {
    #expect(document.bytes == profileBody(["dock"]))
  } else {
    Issue.record("the snapshot profile was not the installed generation")
  }
  #expect(try await opened.store.artifactBytes(account: account, named: "track") == knownTrack)
  corruptTrack(in: opened.url, account: account, version: second.version.rawValue)
  await #expect(throws: StoreFailure.noPlan) {
    _ = try await opened.store.artifactBytes(account: account, named: "track")
  }
  #expect(try await opened.store.installedPlan(for: account) == nil)
  #expect(try await opened.store.profile(account: account, profile: profile) == .notInstalled)
}

@Test("the staged seal bytes are the bytes named by the commit")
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
  try await opened.store.setActiveSession(account: account, profile: profile)
  await transport.prepare(first, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  opened.root.probe.set { event in
    if case .afterRename(let path) = event, path.contains("/generations/") {
      let seal = opened.url.appendingPathComponent(path).appendingPathComponent("sealed.json")
      try Data("{}".utf8).write(to: seal)
    }
  }
  #expect(try await engine.sync(.foreground) == .rejected(reason: "unreadable-manifest", updateNeeded: true, activation: 1))
  #expect(try await opened.store.installedPlan(for: account)?.version == first.version)
  opened.root.probe.set(nil)
  try await opened.store.setActiveSession(account: account, profile: profile)
  #expect(try await engine.sync(.timer) == .installed(second.version, activation: 2))
  let commit = try JSONSerialization.jsonObject(with: Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.commitFile(account)))) as? [String: Any]
  let generation = try #require(commit?["generation"] as? String)
  let digest = try #require(commit?["sealSHA256"] as? String)
  let seal = try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.generation(account, generation)).appendingPathComponent("sealed.json"))
  #expect(SHA256.hex(of: seal) == digest)
}

@Test("an own-profile revision blocks the previous bytes and cleanup resumes")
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
  try await opened.store.setActiveSession(account: account, profile: profile)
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
  try await opened.store.setOwnProfiles([profile: "2"])
  await transport.releaseManifest()
  #expect(try await attempt.value == .rejected(reason: "stale-revision", updateNeeded: true, activation: 1))
  #expect(try await opened.store.installedPlan(for: account) == nil)
  #expect(try await opened.store.profile(account: account, profile: profile) == .notInstalled)
  _ = file
}

@Test("sign-out cancels an in-flight sync and ignores a marker for an older session")
func signOutCancelsBeforeIOAndIgnoresAStaleMarker() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  await transport.prepare(fixture, account: account, profile: profile)
  await transport.armManifestHold()
  let attempt = Task { try await engine.sync(.foreground) }
  while await !transport.isManifestHeld() { await Task.yield() }
  try await opened.store.clearActiveSession()
  await transport.releaseManifest()
  #expect(try await attempt.value == .discardedStaleActivation(activation: 1))
  #expect(try await opened.store.activation().accountID == nil)
  #expect(try await opened.store.installedPlan(for: account) == nil)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.activation().accountID == nil)
  #expect(!FileManager.default.fileExists(atPath: opened.url.appendingPathComponent(AccountLayout.trashDirectory).path))
}

@Test("a commit rename and its directory sync are different steps")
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
    try await opened.store.setActiveSession(account: account, profile: profile)
    await transport.prepare(older, account: account, profile: profile)
    _ = try await engine.sync(.foreground)
    await transport.prepare(newer, account: account, profile: profile)
    opened.root.probe.set { event in
      switch (eventName, event) {
      case ("before", .beforeRename(let path)) where path.hasSuffix("/commit.json"):
        throw InstallInterruption()
      case ("synced", .syncedDirectory(let path)) where path.hasSuffix("/commit.json"):
        throw InstallInterruption()
      default:
        break
      }
    }
    do { _ = try await engine.sync(.foreground) }
    catch is InstallInterruption {}
    let reopened = PlanStore(root: opened.root, clock: opened.clock)
    let version = try await reopened.installedPlan(for: account)?.version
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
  try await opened.store.setActiveSession(account: account, profile: profile)
  await transport.prepare(current, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let alias = String(decoding: current.manifest, as: UTF8.self).replacingOccurrences(of: "\"passes\":", with: "\"Passes\":")
  await transport.prepare(fixture(current, manifest: Data(alias.utf8)), account: account, profile: profile)
  #expect(try await engine.sync(.timer) == .rejected(reason: "alias:Passes", updateNeeded: true, activation: 1))
  try await opened.store.setActiveSession(account: account, profile: profile)
  let flat = String(decoding: current.manifest, as: UTF8.self).replacingOccurrences(of: "\"tracked\":", with: "\"profiles/alpha/tracked\":")
  await transport.prepare(fixture(current, manifest: Data(flat.utf8)), account: account, profile: profile)
  let rejected = try await engine.sync(.foreground)
  #expect(rejected == .rejected(reason: "flat-profile-key:profiles/alpha/tracked", updateNeeded: true, activation: 2))
  #expect(try await opened.store.installedPlan(for: account)?.version == current.version)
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
  try await opened.store.setActiveSession(account: account, profile: profile)
  await transport.prepare(current, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let text = String(decoding: current.manifest, as: UTF8.self)
  let huge = text.replacingOccurrences(of: "\"passes\":{\"bytes\":2", with: "\"passes\":{\"bytes\":8388609")
  await transport.prepare(fixture(current, manifest: Data(huge.utf8)), account: account, profile: profile)
  let before = await transport.counts().artifact
  #expect(try await engine.sync(.timer) == .rejected(reason: "unreadable-manifest", updateNeeded: true, activation: 1))
  #expect(await transport.counts().artifact == before)
  #expect(try await opened.store.installedPlan(for: account)?.version == current.version)
}

private func fixture(_ base: PublishedFixture, manifest: Data) -> PublishedFixture {
  PublishedFixture(version: base.version, manifest: manifest, artifacts: base.artifacts, paths: base.paths, profile: base.profile)
}

private func profileFile(_ root: URL, account: AccountID, profile: String) -> URL {
  let generations = root.appendingPathComponent(AccountLayout.generations(account))
  let names = (try? FileManager.default.contentsOfDirectory(atPath: generations.path)) ?? []
  for name in names {
    let file = generations.appendingPathComponent(name).appendingPathComponent("profile/\(AccountLayout.encode(profile)).json")
    if FileManager.default.fileExists(atPath: file.path) { return file }
  }
  return generations
}
