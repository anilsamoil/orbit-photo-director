import Foundation
@testable import OPDKit
import Testing

@Test("sync installs a verified plan and every trigger refreshes an unchanged manifest")
func syncInstallsAndEveryTriggerReadsTheProfile() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let installed = try await engine.sync(.foreground)
  #expect(installed == .installed(fixture.version, activation: try await opened.store.activation().token))
  let track = try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.artifacts["track"]
  #expect(track == knownTrack)
  let serving = try #require(try await opened.store.servingSnapshot(activation: try await opened.store.activation().token))
  #expect(serving.accountID == account)
  #expect(serving.plan.artifactSHA256["track"] == knownTrackSHA)
  if case .document(let document) = serving.profile {
    #expect(document.targetCount == 1)
  } else {
    Issue.record("selected profile was not installed")
  }

  for trigger in [SyncTrigger.foreground, .connectivity, .timer, .backgroundRefresh] {
    let before = (await transport.counts()).profile
    let outcome = try await engine.sync(trigger)
    #expect(outcome == .unchanged(fixture.version, activation: try await opened.store.activation().token))
    #expect((await transport.counts()).profile == before + 1)
  }
  #expect(try installedPlanVersions(url: opened.url, account: account) == [fixture.version.rawValue])
}

@Test("the same plan version serves refreshed targets and keeps the account floor")
func unchangedVersionRefreshesTargets() async throws {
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
  let refreshed = profileBody(["reef", "dock"])
  await transport.prepare(fixture, account: account, profile: profile, body: refreshed)
  #expect(try await engine.sync(.timer) == .installed(fixture.version, activation: try await opened.store.activation().token))
  if case .document(let document) = try await opened.store.servingSnapshot(activation: try await opened.store.activation().token)?.profile {
    #expect(document.bytes == refreshed)
    #expect(document.targetCount == 2)
  } else {
    Issue.record("refreshed targets were not served")
  }
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == fixture.version)
  let newer = try publishedPlan(version: "20261203T120100Z", profile: refreshed)
  await transport.prepare(newer, account: account, profile: profile, body: refreshed)
  #expect(try await engine.sync(.foreground) == .installed(newer.version, activation: try await opened.store.activation().token))
  let serving = try #require(try await opened.store.servingSnapshot(activation: try await opened.store.activation().token))
  if case .document(let document) = serving.profile {
    #expect(document.bytes == refreshed)
    #expect(document.targetCount == 2)
  } else {
    Issue.record("refreshed profile was not served")
  }
}

@Test("a missing field serves the baseline and keeps the file, and a bad hash, path, or older version leaves the recovered plan")
func rejectedDownloadLeavesTheHealthyPlanCurrent() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(current, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)

  var object = try #require(try JSONSerialization.jsonObject(with: current.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts.removeValue(forKey: "track")
  object["artifacts"] = artifacts
  let missingManifest = try JSONSerialization.data(withJSONObject: object)
  await transport.prepare(PublishedFixture(version: current.version, manifest: missingManifest, artifacts: current.artifacts, paths: current.paths, profile: current.profile), account: account, profile: profile)
  let preserved = try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account)))
  let missing = try await engine.sync(.foreground)
  #expect(missing == .rejected(reason: "missing-field:artifacts.track", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account))) == preserved)

  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.diagnostic(for: account, activation: try await reopened.activation().token) == nil)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  let diagnostic = try #require(try await reopened.diagnostic(for: account, activation: try await reopened.activation().token))
  #expect(diagnostic.reason == "missing-field:artifacts.track")
  #expect(diagnostic.updateNeeded)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token) == nil)
  #expect(try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account))) == preserved)
  var hiddenTrack = knownTrack
  hiddenTrack[0] ^= 0xff
  var hiddenArtifacts = current.artifacts
  hiddenArtifacts["v/\(current.version.rawValue)/track.json"] = hiddenTrack
  await transport.prepare(
    PublishedFixture(version: current.version, manifest: current.manifest, artifacts: hiddenArtifacts, paths: current.paths, profile: current.profile),
    account: account,
    profile: profile
  )
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let hidden = try await engine.sync(.foreground)
  #expect(hidden == .rejected(reason: "hash-mismatch:track", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account))) == preserved)
  await transport.prepare(current, account: account, profile: profile)
  opened.clock.advance(by: 120)
  #expect(try await engine.sync(.foreground) == .unchanged(current.version, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == current.version)

  var badTrack = knownTrack
  badTrack[0] ^= 0xff
  var badArtifacts = current.artifacts
  badArtifacts["v/\(current.version.rawValue)/track.json"] = badTrack
  let badTransport = FixtureTransport()
  await badTransport.prepare(
    PublishedFixture(version: current.version, manifest: current.manifest, artifacts: badArtifacts, paths: current.paths, profile: current.profile),
    account: account,
    profile: profile
  )
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  let badEngine = SyncEngine(store: reopened, transport: badTransport)
  let mismatch = try await badEngine.sync(.connectivity)
  #expect(mismatch == .rejected(reason: "hash-mismatch:track", updateNeeded: true, activation: try await reopened.activation().token))
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan.version == current.version)

  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  await badTransport.prepare(older, account: account, profile: profile)
  let stale = try await badEngine.sync(.foreground)
  #expect(stale == .rejected(reason: "older-version", updateNeeded: false, activation: try await reopened.activation().token))
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan.version == current.version)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.artifacts["track"] == knownTrack)

  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  var escaped = try #require(try JSONSerialization.jsonObject(with: older.manifest) as? [String: Any])
  var escapedArtifacts = try #require(escaped["artifacts"] as? [String: Any])
  escapedArtifacts["passes"] = [
    "bytes": 2,
    "path": "../outbox/pwned.json",
    "sha256": String(repeating: "ab", count: 32),
  ]
  escaped["artifacts"] = escapedArtifacts
  let escapedManifest = try JSONSerialization.data(withJSONObject: escaped)
  let outbox = opened.url.appendingPathComponent(AccountLayout.outboxDirectory(account: account)).appendingPathComponent("kept.txt")
  try FileManager.default.createDirectory(at: outbox.deletingLastPathComponent(), withIntermediateDirectories: true)
  try Data("kept".utf8).write(to: outbox)
  await badTransport.prepare(PublishedFixture(version: older.version, manifest: escapedManifest, artifacts: [:], paths: [], profile: older.profile), account: account, profile: profile)
  let before = (await badTransport.counts()).artifact
  let traversal = try await badEngine.sync(.timer)
  #expect(traversal == .rejected(reason: "bad-artifact-path:passes", updateNeeded: true, activation: try await reopened.activation().token))
  #expect((await badTransport.counts()).artifact == before)
  #expect(try Data(contentsOf: outbox) == Data("kept".utf8))
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan.version == current.version)
}

@Test("a fault before the plan rename leaves the previous plan and a fault after the rename leaves the new plan")
func faultBetweenInstallStepsKeepsTheVerifiedPlan() async throws {
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let parsed = try PlanManifestParser.parse(newer.manifest)
  let steps: [InstallStep] = [.manifest] + parsed.artifacts.map { .artifact($0.path) } + [
    .profile, .verify, .seal, .commit, .retain,
  ]
  let commitIndex = try #require(steps.firstIndex(of: .commit))
  for (index, step) in steps.enumerated() where step != .retain {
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
    switch step {
    case .verify:
      opened.root.probe.set { event in
        if case .bytes(let path) = event, AccountLayout.isHiddenTemp(String(path.split(separator: "/").last ?? "")) { throw InstallInterruption() }
      }
    case .seal:
      opened.root.probe.set { event in
        if case .syncedFile(let path) = event, AccountLayout.isHiddenTemp(String(path.split(separator: "/").last ?? "")) { throw InstallInterruption() }
      }
    case .commit:
      opened.root.probe.set { event in
        if case .beforeDirectorySync(let path) = event, path.hasSuffix("/plan.bin") { throw InstallInterruption() }
      }
    default:
      break
    }
    do {
      if step == .verify || step == .seal || step == .commit {
        _ = try await engine.sync(.backgroundRefresh)
      } else {
        _ = try await engine.perform(.backgroundRefresh, stopAfter: step)
      }
      Issue.record("install continued after \(step)")
    } catch is InstallInterruption {
    }
    opened.root.probe.set(nil)
    let reopened = PlanStore(root: opened.root, clock: opened.clock)
    try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
    let expected = index >= commitIndex ? newer.version : older.version
    let pair = try #require(try await reopened.readPlan(for: account, activation: try await reopened.activation().token))
    #expect(pair.plan.version == expected, "current after \(step)")
    #expect(pair.artifacts["track"] == knownTrack, "track after \(step)")
    for artifact in parsed.artifacts where index >= commitIndex {
      let bytes = try #require(pair.artifacts[artifact.key])
      #expect(SHA256.hex(of: bytes) == artifact.sha256, "hash after \(step) \(artifact.key)")
    }
    let live = try #require(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan)
    #expect(live.version == expected, "served plan after \(step)")
  }
}

@Test("the newest plan is the only retained plan and the outbox stays")
func retentionKeepsCarriedProfilesAndTheOutbox() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let outbox = opened.url.appendingPathComponent(AccountLayout.outboxDirectory(account: account)).appendingPathComponent("entry.json")
  try FileManager.default.createDirectory(at: outbox.deletingLastPathComponent(), withIntermediateDirectories: true)
  try Data("pending".utf8).write(to: outbox)
  let body = profileBody(["reef"])
  let versions = ["20261203T120000Z", "20261203T120100Z", "20261203T120200Z", "20261203T120300Z"]
  for raw in versions {
    let fixture = try publishedPlan(version: raw, profile: body)
    await transport.prepare(fixture, account: account, profile: profile, body: body)
    _ = try await engine.sync(.foreground)
  }
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version.rawValue == "20261203T120300Z")
  #expect(try await opened.store.retainedVersions(for: account, activation: try await opened.store.activation().token).map(\.rawValue) == ["20261203T120300Z"])
  if case .document(let document) = try await opened.store.profile(account: account, profile: profile, activation: try await opened.store.activation().token) {
    #expect(document.bytes == body)
  } else {
    Issue.record("the installed profile bytes were not the last download")
  }
  #expect(try Data(contentsOf: outbox) == Data("pending".utf8))
  let upper = try requireAccount("Ab")
  let lower = try requireAccount("ab")
  #expect(AccountLayout.outboxDirectory(account: upper) != AccountLayout.outboxDirectory(account: lower))
  #expect(!AccountLayout.outboxDirectory(account: account).contains("/acct/"))
}

@Test("a damaged plan file serves the bundled baseline")
func damagedPlanFileServesTheBundledBaseline() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  await transport.prepare(first, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  try Data("{".utf8).write(to: opened.url.appendingPathComponent(AccountLayout.planFile(account)))
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.artifacts["track"] == nil)
}
