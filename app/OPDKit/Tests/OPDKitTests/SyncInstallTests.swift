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
  try await opened.store.setActiveSession(account: account, profile: profile)
  let installed = try await engine.sync(.foreground)
  #expect(installed == .installed(fixture.version, activation: 1))
  let track = try await opened.store.artifactBytes(account: account, named: "track")
  #expect(track == knownTrack)
  let serving = try #require(try await opened.store.servingSnapshot())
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
    #expect(outcome == .unchanged(fixture.version, activation: 1))
    #expect((await transport.counts()).profile == before + 1)
  }
  #expect(try generationVersions(url: opened.url, account: account) == [fixture.version.rawValue])
}

@Test("an unchanged plan version still replaces the selected profile targets")
func unchangedVersionRefreshesTargets() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let refreshed = profileBody(["reef", "dock"])
  await transport.prepare(fixture, account: account, profile: profile, body: refreshed)
  let outcome = try await engine.sync(.timer)
  #expect(outcome == .installed(fixture.version, activation: 1))
  let serving = try #require(try await opened.store.servingSnapshot())
  if case .document(let document) = serving.profile {
    #expect(document.bytes == refreshed)
    #expect(document.targetCount == 2)
  } else {
    Issue.record("refreshed profile was not served")
  }
}

@Test("a missing field, a bad hash, a bad path, and an older version leave the previous plan current")
func rejectedPlansLeaveThePreviousPlan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(current, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)

  var object = try #require(try JSONSerialization.jsonObject(with: current.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts.removeValue(forKey: "track")
  object["artifacts"] = artifacts
  let missingManifest = try JSONSerialization.data(withJSONObject: object)
  await transport.prepare(PublishedFixture(version: current.version, manifest: missingManifest, artifacts: current.artifacts, paths: current.paths, profile: current.profile), account: account, profile: profile)
  let missing = try await engine.sync(.foreground)
  #expect(missing == .rejected(reason: "missing-field:artifacts.track", updateNeeded: true, activation: 1))
  #expect(try await opened.store.installedPlan(for: account)?.version == current.version)

  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  let diagnostic = try #require(try await reopened.diagnostic(for: account))
  #expect(diagnostic.reason == "missing-field:artifacts.track")
  #expect(diagnostic.updateNeeded)
  #expect(try await reopened.installedPlan(for: account)?.version == current.version)

  try await reopened.setActiveSession(account: account, profile: profile)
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
  let badEngine = SyncEngine(store: reopened, transport: badTransport)
  let mismatch = try await badEngine.sync(.connectivity)
  #expect(mismatch == .rejected(reason: "hash-mismatch:track", updateNeeded: true, activation: 2))
  #expect(try await reopened.installedPlan(for: account)?.version == current.version)

  try await reopened.setActiveSession(account: account, profile: profile)
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  await badTransport.prepare(older, account: account, profile: profile)
  let stale = try await badEngine.sync(.foreground)
  #expect(stale == .rejected(reason: "older-version", updateNeeded: false, activation: 3))
  #expect(try await reopened.installedPlan(for: account)?.version == current.version)
  #expect(try await reopened.artifactBytes(account: account, named: "track") == knownTrack)

  try await reopened.setActiveSession(account: account, profile: profile)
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
  #expect(traversal == .rejected(reason: "bad-artifact-path:passes", updateNeeded: true, activation: 4))
  #expect((await badTransport.counts()).artifact == before)
  #expect(try Data(contentsOf: outbox) == Data("kept".utf8))
  #expect(try await reopened.installedPlan(for: account)?.version == current.version)
}

@Test("stopping between every install step keeps a complete verified plan")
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
    try await opened.store.setActiveSession(account: account, profile: profile)
    _ = try await engine.sync(.foreground)
    await transport.prepare(newer, account: account, profile: profile)
    switch step {
    case .verify:
      opened.root.probe.set { event in
        if case .afterRename(let path) = event, path.hasSuffix("/manifest.json") { throw InstallInterruption() }
      }
    case .seal:
      opened.root.probe.set { event in
        if case .afterRename(let path) = event, path.hasSuffix("/sealed.json") { throw InstallInterruption() }
      }
    case .commit:
      opened.root.probe.set { event in
        if case .afterRename(let path) = event, path.hasSuffix("/current.json") { throw InstallInterruption() }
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
    let expected = index >= commitIndex ? newer.version : older.version
    let plan = try #require(try await reopened.installedPlan(for: account))
    #expect(plan.version == expected, "current after \(step)")
    #expect(try await reopened.artifactBytes(account: account, named: "track") == knownTrack, "track after \(step)")
    for artifact in parsed.artifacts where index >= commitIndex {
      let bytes = try await reopened.artifactBytes(account: account, named: artifact.key)
      #expect(SHA256.hex(of: bytes) == artifact.sha256, "hash after \(step) \(artifact.key)")
    }
    let staging = opened.url.appendingPathComponent(AccountLayout.accountDirectory(account)).appendingPathComponent("staging")
    #expect(!FileManager.default.fileExists(atPath: staging.path), "staging remains after \(step)")
  }
}

@Test("collection keeps a carried profile generation and leaves the outbox directory alone")
func retentionKeepsCarriedProfilesAndTheOutbox() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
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
  #expect(try generationVersions(url: opened.url, account: account) == [
    "20261203T120000Z", "20261203T120200Z", "20261203T120300Z",
  ])
  if case .document(let document) = try await opened.store.profile(account: account, profile: profile) {
    #expect(document.bytes == body)
  } else {
    Issue.record("carried profile generation was collected")
  }
  #expect(try Data(contentsOf: outbox) == Data("pending".utf8))
  let upper = try requireAccount("Ab")
  let lower = try requireAccount("ab")
  #expect(AccountLayout.outboxDirectory(account: upper) != AccountLayout.outboxDirectory(account: lower))
  #expect(!AccountLayout.outboxDirectory(account: account).contains("/acct/"))
}

@Test("a corrupt current generation falls back to the previous verified plan")
func corruptCurrentFallsBackToThePreviousPlan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  await transport.prepare(first, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let generations = opened.url.appendingPathComponent(AccountLayout.generations(account))
  for name in try FileManager.default.contentsOfDirectory(atPath: generations.path) {
    let manifestURL = generations.appendingPathComponent(name).appendingPathComponent("manifest.json")
    let manifest = try JSONSerialization.jsonObject(with: Data(contentsOf: manifestURL)) as? [String: Any]
    guard manifest?["version"] as? String == second.version.rawValue else { continue }
    let track = generations.appendingPathComponent(name).appendingPathComponent("files/v/\(second.version.rawValue)/track.json")
    try Data("broken".utf8).write(to: track)
  }
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.installedPlan(for: account)?.version == first.version)
  #expect(try await reopened.artifactBytes(account: account, named: "track") == knownTrack)
}
