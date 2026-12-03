import Foundation
@testable import OPDKit
import Testing

@Test("a confirmed grant removal is not readable from the head, a later corrupt plan, or an older generation")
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
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(removed, account: account, profile: profile, grants: [])
  #expect(try await engine.sync(.foreground) == .installed(removed.version, activation: 1))
  if case .document(let document) = try await opened.store.profile(account: account, profile: profile) {
    #expect(document.bytes == profileBody(["reef"]))
  } else {
    Issue.record("the account profile was dropped without a grant record")
  }
  await transport.prepare(later, account: account, profile: profile, grants: [])
  #expect(try await engine.sync(.timer) == .installed(later.version, activation: 1))
  corruptManifest(in: opened.url, account: account, version: later.version.rawValue)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.installedPlan(for: account)?.version == removed.version)
  if case .document(let document) = try await reopened.profile(account: account, profile: profile) {
    #expect(document.bytes == profileBody(["reef"]))
  } else {
    Issue.record("a corrupt manifest did not fall back to the previous profile")
  }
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
  try await opened.store.setActiveSession(account: account, profile: profile)
  await transport.armProfileHold()
  let first = Task { try await engine.sync(.foreground) }
  while await !transport.isProfileHeld() { await Task.yield() }
  await transport.prepare(fixture, account: account, profile: profile, body: profileBody(["new"]))
  let second = try await engine.sync(.timer)
  await transport.releaseProfile()
  let firstOutcome = try await first.value
  #expect(second == .installed(fixture.version, activation: 1))
  #expect(firstOutcome == .discardedStaleActivation(activation: 1))
  if case .document(let document) = try await opened.store.servingSnapshot()?.profile {
    #expect(document.bytes == profileBody(["new"]))
  } else {
    Issue.record("the earlier attempt published its targets")
  }
}

@Test("a bad current pointer does not wipe that account or the next one")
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
  try await opened.store.setActiveSession(account: first, profile: profile)
  await transport.prepare(planA, account: first, profile: profile)
  _ = try await engine.sync(.foreground)
  try await opened.store.setActiveSession(account: second, profile: profile)
  await transport.prepare(planB, account: second, profile: profile)
  _ = try await engine.sync(.foreground)
  let pointer = opened.url.appendingPathComponent(AccountLayout.commitFile(first))
  try Data(#"{"slots":[]}"#.utf8).write(to: pointer)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.installedPlan(for: first) == nil)
  #expect(try await reopened.installedPlan(for: second)?.version == planB.version)
  #expect(try generationVersions(url: opened.url, account: first) == [planA.version.rawValue])
  #expect(try generationVersions(url: opened.url, account: second) == [planB.version.rawValue])
}

@Test("a crash after seal, after rename, or during retention keeps a verified plan")
func crashesAroundThePointerKeepAVerifiedPlan() async throws {
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  for label in ["sealed", "renamed"] {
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
    opened.root.probe.set { event in
      guard case .afterRename(let path) = event else { return }
      let hit = label == "sealed"
        ? path.hasSuffix("/sealed.json")
        : path.contains("/generations/") && !path.contains("/files/") && !path.contains("/profile/") && !path.hasSuffix(".json")
      if hit { throw InstallInterruption() }
    }
    do {
      _ = try await engine.sync(.foreground)
      Issue.record("publish continued after \(label)")
    } catch is InstallInterruption {}
    opened.root.probe.set(nil)
    let reopened = PlanStore(root: opened.root, clock: opened.clock)
    #expect(try await reopened.installedPlan(for: account)?.version == older.version, "current after \(label)")
  }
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
  let middle = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  await transport.prepare(middle, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let third = try publishedPlan(version: "20261203T120200Z", profile: profileBody(["pier"]))
  await transport.prepare(third, account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  let newest = try publishedPlan(version: "20261203T120300Z", profile: profileBody(["bay"]))
  await transport.prepare(newest, account: account, profile: profile)
  opened.root.probe.set { event in
    if case .beforeRemove(let path) = event, path.contains("/generations/") { throw InstallInterruption() }
  }
  var interrupted = false
  do {
    _ = try await engine.sync(.foreground)
  } catch is InstallInterruption {
    interrupted = true
  }
  #expect(interrupted)
  #expect(try generationVersions(url: opened.url, account: account).contains(third.version.rawValue))
  let pointer = try #require(
    try JSONSerialization.jsonObject(with: Data(contentsOf: opened.url.appendingPathComponent(AccountLayout.commitFile(account))))
      as? [String: Any]
  )
  #expect(pointer["version"] as? String == newest.version.rawValue)
  opened.root.probe.set(nil)
  #expect(try await opened.store.installedPlan(for: account)?.version == newest.version)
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
  try await store.setActiveSession(account: account, profile: alpha)
  _ = try await engine.sync(.foreground)
  await transport.armManifestHold()
  let attempt = Task { try await engine.sync(.connectivity) }
  while await !transport.isManifestHeld() { await Task.yield() }
  let inFlight = await store.currentAttempt(for: account)
  try await store.setActiveSession(account: other, profile: beta)
  try await store.setActiveSession(account: account, profile: alpha)
  #expect(await store.currentAttempt(for: account)?.raw == inFlight?.raw)
  #expect(await store.currentAttempt(for: account)?.generation == inFlight?.generation)
  #expect(try await store.activation().token != 1)
  await transport.failManifest(.unauthorized)
  await transport.releaseManifest()
  #expect(try await attempt.value == .discardedStaleActivation(activation: 1))
  await transport.prepare(fixture, account: account, profile: alpha)
  #expect(try await engine.sync(.foreground) == .unchanged(fixture.version, activation: 3))
}

@Test("a same-size digest mismatch is rejected and tampering does not become current")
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
  try await opened.store.setActiveSession(account: account, profile: profile)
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
  #expect(outcome == .rejected(reason: "hash-mismatch:track", updateNeeded: true, activation: 1))
  #expect(try await opened.store.installedPlan(for: account)?.version == older.version)
  try await opened.store.setActiveSession(account: account, profile: profile)
  let clean = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  await transport.prepare(clean, account: account, profile: profile)
  let replacement = try tamperedTrack()
  #expect(replacement.count == knownTrack.count)
  await opened.store.setAfterSeal { staging in
    try? opened.root.write(replacement, to: "\(staging)/files/v/\(clean.version.rawValue)/track.json")
  }
  #expect(try await engine.sync(.timer) == .rejected(reason: "hash-mismatch:track", updateNeeded: true, activation: 2))
  #expect(try await opened.store.installedPlan(for: account)?.version == older.version)
  try await opened.store.setActiveSession(account: account, profile: profile)
  await opened.store.setAfterSeal(nil)
  #expect(try await engine.sync(.foreground) == .installed(clean.version, activation: 3))
  corruptTrack(in: opened.url, account: account, version: clean.version.rawValue)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.artifactBytes(account: account, named: "track") == knownTrack)
  #expect(try await reopened.installedPlan(for: account)?.version == older.version)
  #expect(try await reopened.versionFloor(for: account) == clean.version)
  let again = SyncEngine(store: reopened, transport: transport)
  await transport.prepare(clean, account: account, profile: profile)
  #expect(try await again.sync(.foreground) == .installed(clean.version, activation: 3))
  #expect(try await reopened.artifactBytes(account: account, named: "track") == knownTrack)
  #expect(try await reopened.installedPlan(for: account)?.version == clean.version)
}

@Test("an unchanged slug still installs a new removed-curated list and keeps the previous list as fallback")
func unchangedSlugRefreshesRemovedCurated() async throws {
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
  let original = profileBody(["reef"])
  let refreshed = profileBody(["dock"], removed: ["hidden"], updatedAt: "2026-12-03T01:02:03.456Z")
  let originalDocument = try ProfileDocumentParser.parse(original, profile: profile)
  await transport.prepare(fixture, account: account, profile: profile, body: refreshed)
  #expect(try await engine.sync(.timer) == .installed(fixture.version, activation: 1))
  if case .document(let document) = try await opened.store.servingSnapshot()?.profile {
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
  if case .document(let document) = try await reopened.profile(account: account, profile: profile) {
    #expect(document.bytes == original)
    #expect(document.removedCuratedIDs == [])
    #expect(document.removedCuratedUpdatedAt == "2026-12-03T00:00:00.123Z")
  } else {
    Issue.record("the unchanged-slug refresh dropped the previous profile")
  }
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
  let generations = root.appendingPathComponent(AccountLayout.generations(account))
  var target: String?
  if newest {
    let pointer = root.appendingPathComponent(AccountLayout.commitFile(account))
    if let data = try? Data(contentsOf: pointer),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    {
      target = object["generation"] as? String
    }
  }
  guard let names = try? FileManager.default.contentsOfDirectory(atPath: generations.path) else { return }
  for name in names where target == nil || name == target {
    let manifestURL = generations.appendingPathComponent(name).appendingPathComponent("manifest.json")
    guard let data = try? Data(contentsOf: manifestURL),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      object["version"] as? String == version || target != nil
    else { continue }
    try? Data("{".utf8).write(to: manifestURL)
    if target != nil { break }
  }
}

func corruptTrack(in root: URL, account: AccountID, version: String) {
  let generations = root.appendingPathComponent(AccountLayout.generations(account))
  guard let names = try? FileManager.default.contentsOfDirectory(atPath: generations.path) else { return }
  for name in names {
    let manifestURL = generations.appendingPathComponent(name).appendingPathComponent("manifest.json")
    guard let data = try? Data(contentsOf: manifestURL),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      object["version"] as? String == version
    else { continue }
    let track = generations.appendingPathComponent(name).appendingPathComponent("files/v/\(version)/track.json")
    if let replacement = try? tamperedTrack() {
      try? replacement.write(to: track)
    }
  }
}
