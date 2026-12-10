import Foundation
import Synchronization
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif
@testable import OPDKit
import Testing

@Test("a failed download keeps the profile and a damaged file serves the baseline")
func confirmedRemovalStaysOutOfThePlan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let original = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(original, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)

  let blocked = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  await transport.prepare(blocked, account: account, profile: profile, grants: [])
  await transport.failManifest(.unavailable)
  let failed = try await engine.sync(.foreground)
  #expect(failed == .rejected(reason: "transport-unavailable", updateNeeded: false, activation: try await opened.store.activation().token))
  if case .document(let document) = try await opened.store.profile(account: account, profile: profile, activation: try await opened.store.activation().token) {
    #expect(document.bytes == profileBody(["reef"]))
  } else {
    Issue.record("a failed download removed the account profile")
  }
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == original.version)

  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let removed = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["reef"]))
  await transport.prepare(removed, account: account, profile: profile, grants: [])
  #expect(try await engine.sync(.timer) == .installed(removed.version, activation: try await opened.store.activation().token))
  corruptTrack(in: opened.url, account: account, version: removed.version.rawValue)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
  #expect(try await reopened.profile(account: account, profile: profile, activation: try await reopened.activation().token) == .notInstalled)
  #expect(try await reopened.versionFloor(for: account, activation: try await reopened.activation().token) == nil)
}

@Test("a rename fault leaves the previous plan in place")
func renameFaultLeavesThePreviousPlan() async throws {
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
    if case .beforeRename(let path) = event, path.hasSuffix("/plan.bin") { throw InstallInterruption() }
  }
  var interrupted = false
  do {
    _ = try await engine.sync(.foreground)
  } catch is InstallInterruption {
    interrupted = true
  }
  #expect(interrupted)
  let during = try #require(try PlanCodec.decode(Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account))), account: account))
  #expect(during.manifest.version == older.version)
  #expect(try await opened.store.versionFloor(for: account, activation: try await opened.store.activation().token) == older.version)
  opened.root.probe.set(nil)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan.version == older.version)
  #expect(try await reopened.versionFloor(for: account, activation: try await reopened.activation().token) == older.version)
}

@Test("a reopened store installs the next plan after a new session")
func reopenedStoreInstallsTheNextPlan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(first, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await engine.sync(.foreground) == .installed(first.version, activation: try await opened.store.activation().token))
  #expect(FileManager.default.fileExists(atPath: opened.url.appendingPathComponent(AccountLayout.planFile(account)).path))
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  let again = SyncEngine(store: reopened, transport: transport)
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  await transport.prepare(second, account: account, profile: profile)
  #expect(try await again.sync(.timer) == .installed(second.version, activation: try await reopened.activation().token))
  #expect(!FileManager.default.fileExists(atPath: opened.url.appendingPathComponent("generations").path))
}

@Test("selecting beta installs that profile document and does not serve alpha")
func regrantPublishesTheNewDocument() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let alphaBody = profileBody(["reef"], profile: "alpha")
  let betaBody = profileBody(["dock"], profile: "beta")
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  let first = try publishedPlan(version: "20261203T120000Z", profile: alphaBody)
  await transport.prepare(first, account: account, profile: alpha, body: alphaBody, grants: [alpha, beta])
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  _ = try await engine.sync(.foreground)
  #expect(try await opened.store.profile(account: account, profile: beta, activation: try await opened.store.activation().token) == .notInstalled)

  let removed = try publishedPlan(version: "20261203T120100Z", profile: alphaBody)
  await transport.prepare(removed, account: account, profile: alpha, body: alphaBody, grants: [alpha])
  _ = try await engine.sync(.foreground)
  #expect(try await opened.store.profile(account: account, profile: beta, activation: try await opened.store.activation().token) == .notInstalled)

  try await opened.store.setActiveSession(account: account, profile: beta, revision: "1")
  let restored = try publishedPlan(version: "20261203T120200Z", profile: betaBody)
  await transport.prepare(restored, account: account, profile: beta, body: betaBody, grants: [alpha, beta])
  #expect(try await engine.sync(.timer) == .installed(restored.version, activation: try await opened.store.activation().token))
  if case .document(let document) = try await opened.store.profile(account: account, profile: beta, activation: try await opened.store.activation().token) {
    #expect(document.bytes == betaBody)
  } else {
    Issue.record("regrant stayed removed")
  }
  #expect(try await opened.store.profile(account: account, profile: alpha, activation: try await opened.store.activation().token) == .notInstalled)
}

@Test("switching the active account and switching back changes only the activation")
func failedSessionWriteKeepsOneActivation() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let other = try requireAccount("other")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  try await opened.store.setActiveSession(account: other, profile: beta, revision: "1")
  #expect(try await opened.store.activation().accountID == other)
  try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  #expect(try await opened.store.activation().accountID == account)
}

@Test("a reopened store is signed out until a session is set")
func sessionLoadRetriesAfterAFailedRead() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.activation().accountID == nil)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.activation().accountID == account)
}

@Test("a seal-invalid plan serves the baseline and refuses the next install")
func sealInvalidPlanHasNoFloorAndRecoversFromAFreshResponse() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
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
  _ = try await engine.sync(.foreground)
  corruptTrack(in: opened.url, account: account, version: second.version.rawValue)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
  #expect(try await reopened.versionFloor(for: account, activation: try await reopened.activation().token) == nil)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.artifacts["track"] == nil)
  let damaged = try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account)))
  await transport.prepare(second, account: account, profile: profile)
  let retry = SyncEngine(store: reopened, transport: transport)
  #expect(try await retry.sync(.timer) == .rejected(reason: "invalid-plan", updateNeeded: true, activation: try await reopened.activation().token))
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token) == nil)
  #expect(try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account))) == damaged)
}

@Test("a profile artifact for a profile outside the grant set is not installed")
func ungrantedProfileArtifactIsRejected() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(current, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let personal = Data("[]".utf8)
  var object = try #require(try JSONSerialization.jsonObject(with: current.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts["profiles"] = [
    "beta": [
      "passes": [
        "bytes": personal.count,
        "path": "v/\(current.version.rawValue)/personal.json",
        "sha256": SHA256.hex(of: personal),
      ],
    ],
  ]
  object["artifacts"] = artifacts
  let manifest = try JSONSerialization.data(withJSONObject: object)
  var bodies = current.artifacts
  bodies["v/\(current.version.rawValue)/personal.json"] = personal
  let incoming = PublishedFixture(
    version: current.version,
    manifest: manifest,
    artifacts: bodies,
    paths: bodies.keys.sorted(),
    profile: current.profile
  )
  let fetched = (await transport.counts()).artifact
  await transport.prepare(incoming, account: account, profile: profile, grants: [])
  let rejected = try await engine.sync(.foreground)
  #expect(rejected == .rejected(reason: "private-profile", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect((await transport.counts()).artifact == fetched + current.paths.count)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == current.version)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.artifacts["profiles/beta/passes"] == nil)
}

@Test("artifact byte counts keep an integer Double cannot represent")
func artifactByteCountKeepsTheExactInteger() throws {
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let text = String(decoding: fixture.manifest, as: UTF8.self)
  let rewritten = text.replacingOccurrences(
    of: "\"passes\":{\"bytes\":2",
    with: "\"passes\":{\"bytes\":9007199254740993"
  )
  let manifest = try PlanManifestParser.parse(Data(rewritten.utf8))
  let passes = try #require(manifest.artifacts.first { $0.key == "passes" })
  #expect(passes.byteCount == 9_007_199_254_740_993)
}

@Test("profile downloads follow the profile argument")
func transportReturnsTheRequestedProfile() async throws {
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let alphaBody = profileBody(["reef"], profile: "alpha")
  let betaBody = profileBody(["dock"], profile: "beta")
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: alpha, body: alphaBody, grants: [alpha, beta])
  await transport.prepare(fixture, account: account, profile: beta, body: betaBody, grants: [alpha, beta])
  #expect(try await transport.profileState(for: account, profile: alpha) == alphaBody)
  #expect(try await transport.profileState(for: account, profile: beta) == betaBody)
}

@Test("the protection class is requested before the first byte")
func protectionPrecedesBytes() throws {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("opd-protect-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: url) }
  let root = DirectoryFileRoot(root: url, availability: StorageGate(true))
  let seen = Mutex<[DiskEvent]>([])
  root.probe.set { event in
    switch event {
    case .protect, .bytes:
      seen.withLock { $0.append(event) }
    default:
      break
    }
  }
  try root.write(Data("x".utf8), to: "note")
  let events = seen.withLock { $0 }
  let protect = try #require(events.firstIndex { if case .protect = $0 { true } else { false } })
  let bytes = try #require(events.firstIndex { if case .bytes = $0 { true } else { false } })
  #expect(protect < bytes)
}

@Test("a root under a symlinked ancestor can be opened")
func ancestorSymlinkStillOpensTheRealDirectory() throws {
  let base = FileManager.default.temporaryDirectory.appendingPathComponent("opd-ancestor-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: base) }
  let real = base.appendingPathComponent("real")
  try FileManager.default.createDirectory(at: real, withIntermediateDirectories: true)
  let link = base.appendingPathComponent("link")
  try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
  let root = DirectoryFileRoot(root: link.appendingPathComponent("store"), availability: StorageGate(true))
  try root.write(Data("kept".utf8), to: "note")
  #expect(try Data(contentsOf: real.appendingPathComponent("store/note")) == Data("kept".utf8))
}

@Test("a rocket-emoji launch label does not block sync")
func rocketEmojiArtifactDoesNotBlockSync() async throws {
  let passes = Data(#"[{"target_name":"\ud83d\ude80 Falcon"}]"#.utf8)
  try PlanManifestParser.validate(key: "passes", data: passes)
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  var fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let path = "v/\(fixture.version.rawValue)/passes.json"
  fixture.artifacts[path] = passes
  var object = try #require(try JSONSerialization.jsonObject(with: fixture.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  var entry = try #require(artifacts["passes"] as? [String: Any])
  entry["bytes"] = passes.count
  entry["sha256"] = SHA256.hex(of: passes)
  artifacts["passes"] = entry
  object["artifacts"] = artifacts
  fixture.manifest = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await engine.sync(.foreground) == .installed(fixture.version, activation: try await opened.store.activation().token))
  let stored = try #require(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.artifacts["passes"])
  let parsed = try #require(try JSONSerialization.jsonObject(with: stored) as? [[String: Any]])
  #expect(parsed.first?["target_name"] as? String == "🚀 Falcon")
}

@Test("personal target names use the worker UTF-16 limit")
func personalTargetNameUsesUTF16Units() throws {
  let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  let fixture = try JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("fixtures/name-utf16.json")))
  let object = try #require(fixture as? [String: Any])
  let accepted = try #require(object["accepted"] as? String)
  let rejected = try #require(object["rejected"] as? String)
  #expect(accepted.utf16.count == 200)
  #expect(rejected.utf16.count == 202)
  let alpha = try requireProfile("alpha")
  let within = profileBodyNamed(accepted)
  #expect(try ProfileDocumentParser.parse(within, profile: alpha).targetCount == 1)
  #expect(throws: PlanRejection.self) {
    try ProfileDocumentParser.parse(profileBodyNamed(rejected), profile: alpha)
  }
}

@Test("a slash in a profile artifact key is rejected")
func nestedProfileArtifactStillRequiresAGrant() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(current, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let personal = Data("[]".utf8)
  var object = try #require(try JSONSerialization.jsonObject(with: current.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts["profiles"] = [
    "alpha": [
      "nested/name": [
        "bytes": personal.count,
        "path": "v/\(current.version.rawValue)/personal.json",
        "sha256": SHA256.hex(of: personal),
      ],
    ],
  ]
  object["artifacts"] = artifacts
  object["version"] = "20261203T120100Z"
  let version = try #require(PlanVersion("20261203T120100Z"))
  var bodies = current.artifacts
  for (path, body) in current.artifacts {
    let renamed = path.replacingOccurrences(of: current.version.rawValue, with: version.rawValue)
    bodies[renamed] = body
  }
  bodies["v/\(version.rawValue)/personal.json"] = personal
  let manifestText = String(decoding: try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]), as: UTF8.self)
    .replacingOccurrences(of: current.version.rawValue, with: version.rawValue)
  let incoming = PublishedFixture(
    version: version,
    manifest: Data(manifestText.utf8),
    artifacts: bodies,
    paths: bodies.keys.sorted(),
    profile: current.profile
  )
  await transport.prepare(incoming, account: account, profile: profile, grants: [])
  let rejected = try await engine.sync(.timer)
  #expect(rejected == .rejected(reason: "flat-profile-key:profiles/alpha/nested/name", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == current.version)
}

@Test("two artifact refs cannot share one disk path")
func twoRefsCannotShareOneDiskPath() throws {
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let text = String(decoding: fixture.manifest, as: UTF8.self)
  let shared = text
    .replacingOccurrences(of: "\"tracked\":{\"bytes\":14", with: "\"tracked\":{\"bytes\":11")
    .replacingOccurrences(
      of: "v\\/\(fixture.version.rawValue)\\/tracked.json",
      with: "v\\/\(fixture.version.rawValue)\\/status.json"
    )
  do {
    _ = try PlanManifestParser.parse(Data(shared.utf8))
    Issue.record("a shared disk path was accepted")
  } catch let rejection as PlanRejection {
    #expect(rejection.reason == "duplicate-key")
  }
}

@Test("duplicate manifest keys do not crash and do not replace the plan")
func duplicateManifestKeysLeaveTheVerifiedPlan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let current = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(current, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let text = String(decoding: current.manifest, as: UTF8.self)
  let duplicated = text.replacingOccurrences(of: "\"passes\":", with: "\"passes\":{},\"passes\":")
  let incoming = PublishedFixture(
    version: current.version,
    manifest: Data(duplicated.utf8),
    artifacts: current.artifacts,
    paths: current.paths,
    profile: current.profile
  )
  await transport.prepare(incoming, account: account, profile: profile)
  let rejected = try await engine.sync(.timer)
  #expect(rejected == .rejected(reason: "duplicate-key", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == current.version)
}

@Test("a damaged plan file serves the baseline")
func wrongPointerDoesNotDeleteTheVerifiedGeneration() async throws {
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
  let pointer = opened.url.appendingPathComponent(AccountLayout.planFile(account))
  try Data(#"{"generation":"abcdefabcdefabcd"}"#.utf8).write(to: pointer)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
  #expect(try installedPlanVersions(url: opened.url, account: account) == [])
}

@Test("a failed sign-out does not leave the activation live")
func failedSignOutClearsTheLiveActivation() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  try await opened.store.clearActiveSession()
  #expect(try await opened.store.activation().accountID == nil)
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  #expect(try await engine.sync(.foreground) == .noActiveSession)
}

@Test("a locked store read is not remembered as a failure")
func lockedStoreReadIsNotRemembered() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  opened.gate.set(false)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  await #expect(throws: StoreFailure.storageUnavailable) {
    _ = try await reopened.activation()
  }
  opened.gate.set(true)
  #expect(try await reopened.activation().accountID == nil)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.activation().accountID == account)
}

@Test("a failed manifest refresh keeps the installed profile bytes")
func revisionAdvanceDropsStaleProfileBytes() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let original = profileBody(["reef"])
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: original)
  let transport = FixtureTransport()
  await transport.prepare(fixture, account: account, profile: profile, revision: "1")
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await engine.sync(.foreground)
  let newer = try publishedPlan(version: "20261203T120100Z", profile: original)
  await transport.prepare(newer, account: account, profile: profile, revision: "2")
  await transport.failManifest(.unavailable)
  _ = try await engine.sync(.foreground)
  if case .document(let document) = try await opened.store.profile(account: account, profile: profile, activation: try await opened.store.activation().token) {
    #expect(document.bytes == original)
  } else {
    Issue.record("a failed refresh deleted the account profile")
  }
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan.version == fixture.version)
}

@Test("switching away and back still serves the untouched account after the other plan file is damaged")
func switchBackKeepsTheVerifiedPlan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let first = try requireAccount("acct")
  let second = try requireAccount("other")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let planA = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"], profile: "alpha"))
  let planB = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"], profile: "beta"))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: first, profile: alpha, revision: "1")
  await transport.prepare(planA, account: first, profile: alpha)
  _ = try await engine.sync(.foreground)
  try await opened.store.setActiveSession(account: second, profile: beta, revision: "1")
  await transport.prepare(planB, account: second, profile: beta)
  _ = try await engine.sync(.foreground)
  #expect(try await opened.store.readPlan(for: second, activation: try await opened.store.activation().token)?.plan.version == planB.version)
  #expect(try await opened.store.profile(account: second, profile: beta, activation: try await opened.store.activation().token) != .notInstalled)
  try await opened.store.setActiveSession(account: first, profile: alpha, revision: "1")
  let pointer = opened.url.appendingPathComponent(AccountLayout.planFile(first))
  try Data(#"{"generation":"abcdefabcdefabcd"}"#.utf8).write(to: pointer)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: second, profile: beta, revision: "1")
  #expect(try await reopened.readPlan(for: second, activation: try await reopened.activation().token)?.plan.version == planB.version)
  try await reopened.setActiveSession(account: first, profile: alpha, revision: "1")
  #expect(try await reopened.readPlan(for: first, activation: try await reopened.activation().token)?.plan == nil)
}

@Test("a damaged plan file stays in place and refuses the same response")
func damagedPlanFileStaysInPlace() async throws {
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
  corruptManifest(in: opened.url, account: account, version: fixture.version.rawValue, newest: true)
  let damaged = try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account)))
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token) == nil)
  #expect(try await engine.sync(.timer) == .rejected(reason: "invalid-plan", updateNeeded: true, activation: try await opened.store.activation().token))
  #expect(try Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.planFile(account))) == damaged)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token) == nil)
  #expect(try await reopened.versionFloor(for: account, activation: try await reopened.activation().token) == nil)
}

@Test("an extra file beside the plan is not served")
func extraFileBesideThePlanIsNotServed() async throws {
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
  let pointer = opened.url.appendingPathComponent(AccountLayout.planFile(account))
  let original = try Data(contentsOf: pointer)
  let next = opened.url.appendingPathComponent(AccountLayout.accountDirectory(account)).appendingPathComponent("pointer.next")
  try Data(#"{"generation":"abcdefabcdefabcd","version":"20261203T130000Z"}"#.utf8).write(to: next)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  _ = try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan
  #expect(try Data(contentsOf: pointer) == original)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan.version == fixture.version)
}

@Test("a failed sign-out stays signed out after the store is opened again")
func failedSignOutStaysFailedAfterRestart() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile, revision: "1")
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  let engine = SyncEngine(store: opened.store, transport: transport)
  await transport.prepare(fixture, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  opened.root.probe.set { event in
    if case .beforeRename(let path) = event, path.hasPrefix(AccountLayout.trashDirectory) { throw StoreFailure.io("session") }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.clearActiveSession()
  }
  #expect(try await opened.store.activation().accountID == nil)
  #expect(try await opened.store.readPlan(for: account, activation: try await opened.store.activation().token)?.plan == nil)
  opened.root.probe.set(nil)
  try await opened.store.clearActiveSession()
  #expect(try await opened.store.activation().accountID == nil)
  #expect(try opened.root.exists(AccountLayout.accountDirectory(account)) == false)
}

@Test("an access error is not a missing file")
func accessDeniedIsNotAMissingFile() throws {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("opd-access-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: url) }
  let root = DirectoryFileRoot(root: url, availability: StorageGate(true))
  try root.write(Data("secret".utf8), to: "locked/secret")
  let directory = url.appendingPathComponent("locked")
  try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: directory.path)
  defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path) }
  do {
    _ = try root.read("locked/secret")
    Issue.record("a denied read looked successful")
  } catch let error as StoreFailure {
    if case .io(let reason) = error { #expect(reason == "access") } else { Issue.record("denied read was \(error)") }
  }
  do {
    _ = try root.exists("locked/secret")
    Issue.record("a denied existence check looked successful")
  } catch let error as StoreFailure {
    if case .io(let reason) = error { #expect(reason == "access") } else { Issue.record("denied existence was \(error)") }
  }
  #expect(try root.exists("absent") == false)
}

@Test("a seal without the selected profile is not live")
func sealWithoutTheSelectedProfileIsNotLive() async throws {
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
  try Data("not-a-plan".utf8).write(to: opened.url.appendingPathComponent(AccountLayout.planFile(account)))
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan == nil)
}

@Test("an extra file is not served as the plan")
func orphanGenerationIsNotServed() async throws {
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
  let orphan = opened.url.appendingPathComponent("orphan.bin")
  try Data("orphan".utf8).write(to: orphan)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  try await reopened.setActiveSession(account: account, profile: profile, revision: "1")
  #expect(try await reopened.readPlan(for: account, activation: try await reopened.activation().token)?.plan.version == fixture.version)
}

@Test("refusing a symlink does not leak a directory handle")
func symlinkRefusalDoesNotLeakAHandle() throws {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("opd-leak-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: url) }
  let root = DirectoryFileRoot(root: url, availability: StorageGate(true))
  try root.write(Data("safe".utf8), to: "accounts/aa/note")
  let outside = url.appendingPathComponent("outside")
  try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
  let link = url.appendingPathComponent("accounts/aa")
  try FileManager.default.removeItem(at: link)
  try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
  let before = descriptorCount()
  for _ in 0..<100 {
    #expect(throws: StoreFailure.self) {
      try root.write(Data("pwned".utf8), to: "accounts/aa/note")
    }
  }
  #expect(descriptorCount() < before + 40)
  #expect(!FileManager.default.fileExists(atPath: outside.appendingPathComponent("note").path))
}

@Test("a file and its directory are synced before the write is visible")
func fileAndDirectoryAreSynced() throws {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("opd-sync-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: url) }
  let root = DirectoryFileRoot(root: url, availability: StorageGate(true))
  let seen = Mutex<[DiskEvent]>([])
  root.probe.set { event in
    seen.withLock { $0.append(event) }
  }
  try root.write(Data("x".utf8), to: "note")
  let events = seen.withLock { $0 }
  let file = try #require(events.firstIndex { if case .syncedFile("note") = $0 { true } else { false } })
  let rename = try #require(events.firstIndex { if case .beforeRename("note") = $0 { true } else { false } })
  let directory = try #require(events.firstIndex { if case .syncedDirectory("note") = $0 { true } else { false } })
  #expect(file < rename)
  #expect(rename < directory)
}

@Test("manifest JSON deeper than the cap is rejected")
func deepManifestIsRejected() throws {
  var nested = "{}"
  for _ in 0..<40 { nested = "{\"a\":\(nested)}" }
  let data = Data(nested.utf8)
  var scanThrew = false
  do { _ = try JSONScan.scan(data) } catch { scanThrew = true }
  #expect(scanThrew)
  #expect(throws: PlanRejection.self) {
    _ = try PlanManifestParser.parse(data)
  }
}

@Test("each artifact keeps the byte count from its own object")
func byteCountsStayWithTheirOwnObject() throws {
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let text = String(decoding: fixture.manifest, as: UTF8.self)
  let rewritten = text.replacingOccurrences(
    of: "\"passes\":{\"bytes\":2",
    with: "\"passes\":{\"bytes\":9007199254740993"
  )
  let manifest = try PlanManifestParser.parse(Data(rewritten.utf8))
  let passes = try #require(manifest.artifacts.first { $0.key == "passes" })
  let track = try #require(manifest.artifacts.first { $0.key == "track" })
  #expect(passes.byteCount == 9_007_199_254_740_993)
  #expect(track.byteCount == knownTrack.count)
  #expect(passes.byteCount != track.byteCount)
}

private func descriptorCount() -> Int {
  var count = 0
  for number in 0..<512 {
    if fcntl(Int32(number), F_GETFD) != -1 { count += 1 }
  }
  return count
}

private func profileBodyNamed(_ name: String) -> Data {
  let escaped = name.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
  let body = """
  {"removedCuratedIds":[],"removedCuratedUpdatedAt":"2026-12-03T00:00:00.123Z","targets":[{"createdAt":"2026-12-03T00:00:00.123Z","id":"personal:alpha:reef","lat":12.5,"lon":40.25,"name":"\(escaped)","priority":5}]}
  """
  return Data(body.utf8)
}
