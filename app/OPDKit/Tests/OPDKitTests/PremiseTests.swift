import Foundation
import Synchronization
@testable import OPDKit
import Testing

@Test("a confirmed removal stays removed when the download fails or the new generation is corrupt")
func confirmedRemovalStaysOutOfThePlan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let original = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(original, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)

  let blocked = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  await transport.prepare(blocked, account: account, profile: profile, grants: [])
  await transport.failManifest(.unavailable)
  let failed = try await engine.sync(.foreground)
  #expect(failed == .rejected(reason: "transport-unavailable", updateNeeded: false, activation: 1))
  #expect(try await opened.store.profile(account: account, profile: profile) == .removed)
  #expect(try await opened.store.installedPlan(for: account)?.version == original.version)

  try await opened.store.setActiveSession(account: account, profile: profile)
  let removed = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["reef"]))
  await transport.prepare(removed, account: account, profile: profile, grants: [])
  #expect(try await engine.sync(.timer) == .installed(removed.version, activation: 2))
  corruptManifest(in: opened.url, account: account, version: removed.version.rawValue, newest: true)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.profile(account: account, profile: profile) == .removed)
  #expect(try await reopened.servingSnapshot()?.profile == .removed)
  #expect(try await reopened.versionFloor(for: account) == removed.version)
}

@Test("a failed pointer rename does not publish, and the next open repairs the pointer")
func pointerRenameFailureDoesNotServeThePreparedGeneration() async throws {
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
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(newer, account: account, profile: profile)
  opened.root.probe.set { event in
    if case .beforeRename(let path) = event, path.hasSuffix("/current.json") { throw InstallInterruption() }
  }
  var interrupted = false
  do {
    _ = try await engine.sync(.foreground)
  } catch is InstallInterruption {
    interrupted = true
  }
  #expect(interrupted)
  let pointerURL = opened.url.appendingPathComponent(AccountLayout.currentPointer(account))
  let during = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: pointerURL)) as? [String: Any])
  #expect(during["version"] as? String == older.version.rawValue)
  let pending = opened.url.appendingPathComponent(AccountLayout.pointerNext(account))
  #expect(FileManager.default.fileExists(atPath: pending.path))
  opened.root.probe.set(nil)
  #expect(try await opened.store.installedPlan(for: account)?.version == newer.version)
  #expect(!FileManager.default.fileExists(atPath: pending.path))
  let repaired = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: pointerURL)) as? [String: Any])
  #expect((repaired["generation"] as? String)?.contains("-") == true)
  #expect(repaired["version"] as? String == newer.version.rawValue)
}

@Test("reopening the store does not reuse the attempt counter as a generation name")
func generationIdentitySurvivesReopenAndAnOrphan() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let orphan = opened.url.appendingPathComponent(AccountLayout.generation(account, "0000000000000001"))
  try FileManager.default.createDirectory(at: orphan, withIntermediateDirectories: true)
  try Data("orphan".utf8).write(to: orphan.appendingPathComponent("sealed.json"))
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let transport = FixtureTransport()
  await transport.prepare(first, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  #expect(try await engine.sync(.foreground) == .installed(first.version, activation: 1))
  let directory = opened.url.appendingPathComponent(AccountLayout.generations(account))
  let names = try FileManager.default.contentsOfDirectory(atPath: directory.path).filter { !$0.hasPrefix(".") }
  #expect(!names.isEmpty)
  #expect(names.allSatisfy { $0.contains("-") })
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  let again = SyncEngine(store: reopened, transport: transport)
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  await transport.prepare(second, account: account, profile: profile)
  #expect(try await again.sync(.timer) == .installed(second.version, activation: 1))
}

@Test("a regrant publishes the new profile document")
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
  try await opened.store.setActiveSession(account: account, profile: alpha)
  _ = try await engine.sync(.foreground)
  #expect(try await opened.store.profile(account: account, profile: beta) == .notInstalled)

  let removed = try publishedPlan(version: "20261203T120100Z", profile: alphaBody)
  await transport.prepare(removed, account: account, profile: alpha, body: alphaBody, grants: [alpha])
  _ = try await engine.sync(.foreground)
  #expect(try await opened.store.profile(account: account, profile: beta) == .removed)

  try await opened.store.setActiveSession(account: account, profile: beta)
  let restored = try publishedPlan(version: "20261203T120200Z", profile: betaBody)
  await transport.prepare(restored, account: account, profile: beta, body: betaBody, grants: [alpha, beta])
  #expect(try await engine.sync(.timer) == .installed(restored.version, activation: 2))
  if case .document(let document) = try await opened.store.profile(account: account, profile: beta) {
    #expect(document.bytes == betaBody)
  } else {
    Issue.record("regrant stayed removed")
  }
  if case .document(let saved) = try await opened.store.profile(account: account, profile: alpha) {
    #expect(saved.bytes == alphaBody)
  } else {
    Issue.record("regrant dropped the other profile")
  }
}

@Test("a failed session write keeps memory and disk on the previous activation")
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
  try await opened.store.setActiveSession(account: account, profile: alpha)
  opened.root.probe.set { event in
    if case .beforeRename(let path) = event, path == AccountLayout.session { throw StoreFailure.io("session") }
  }
  await #expect(throws: StoreFailure.self) {
    try await opened.store.setActiveSession(account: other, profile: beta)
  }
  #expect(try await opened.store.activation().accountID == account)
  let stored = try JSONSerialization.jsonObject(with: Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.session)))
  #expect((stored as? [String: Any])?["account"] as? String == account.rawValue)
}

@Test("a failed session read does not stick")
func sessionLoadRetriesAfterAFailedRead() async throws {
  let opened = try OpenedStore.make()
  defer {
    opened.root.probe.set(nil)
    opened.close()
  }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  try await opened.store.setActiveSession(account: account, profile: profile)
  opened.root.probe.set { event in
    if case .beforeRead(let path) = event, path == AccountLayout.session { throw StoreFailure.io("read") }
  }
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  await #expect(throws: StoreFailure.self) {
    _ = try await reopened.activation()
  }
  opened.root.probe.set(nil)
  #expect(try await reopened.activation().accountID == account)
}

@Test("a corrupt current generation does not lower the version floor")
func corruptGenerationDoesNotLowerTheVersionFloor() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let first = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let second = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  let transport = FixtureTransport()
  await transport.prepare(first, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(second, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  corruptTrack(in: opened.url, account: account, version: second.version.rawValue)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.installedPlan(for: account)?.version == first.version)
  #expect(try await reopened.versionFloor(for: account) == second.version)
  await transport.prepare(first, account: account, profile: profile)
  let retry = SyncEngine(store: reopened, transport: transport)
  #expect(try await retry.sync(.timer) == .rejected(reason: "older-version", updateNeeded: false, activation: 1))
  #expect(try await reopened.versionFloor(for: account) == second.version)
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
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let personal = Data("[]".utf8)
  var object = try #require(try JSONSerialization.jsonObject(with: current.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts["profiles"] = [
    "alpha": [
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
  await transport.prepare(incoming, account: account, profile: profile, grants: [])
  let rejected = try await engine.sync(.foreground)
  #expect(rejected == .rejected(reason: "ungranted-artifact:profiles/alpha/passes", updateNeeded: false, activation: 1))
  #expect(try await opened.store.installedPlan(for: account)?.version == current.version)
  await #expect(throws: StoreFailure.self) {
    _ = try await opened.store.artifactBytes(account: account, named: "profiles/alpha/passes")
  }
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

@Test("a root reached through an ancestor symlink is refused")
func ancestorSymlinkIsRefused() throws {
  let base = FileManager.default.temporaryDirectory.appendingPathComponent("opd-ancestor-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: base) }
  let real = base.appendingPathComponent("real")
  try FileManager.default.createDirectory(at: real, withIntermediateDirectories: true)
  let link = base.appendingPathComponent("link")
  try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
  let root = DirectoryFileRoot(root: link.appendingPathComponent("store"), availability: StorageGate(true))
  #expect(throws: StoreFailure.self) {
    try root.write(Data("pwned".utf8), to: "note")
  }
  #expect(!FileManager.default.fileExists(atPath: real.appendingPathComponent("store/note").path))
}
