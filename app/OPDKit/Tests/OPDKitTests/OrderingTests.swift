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
  #expect(try await engine.sync(.foreground) == .installed(removed.version))
  #expect(try await opened.store.profile(account: account, profile: profile) == .removed)
  #expect(try await opened.store.servingSnapshot()?.profile == .removed)
  await transport.prepare(later, account: account, profile: profile, grants: [])
  #expect(try await engine.sync(.timer) == .installed(later.version))
  corruptManifest(in: opened.url, account: account, version: later.version.rawValue)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.installedPlan(for: account)?.version == removed.version)
  #expect(try await reopened.profile(account: account, profile: profile) == .removed)
  #expect(try await reopened.servingSnapshot()?.profile == .removed)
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
  #expect(second == .installed(fixture.version))
  #expect(firstOutcome == .discardedStaleActivation)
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
  let pointer = opened.url.appendingPathComponent(AccountLayout.currentPointer(first))
  try Data(#"{"slots":[]}"#.utf8).write(to: pointer)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.installedPlan(for: first)?.version == planA.version)
  #expect(try await reopened.installedPlan(for: second)?.version == planB.version)
  #expect(try generationVersions(url: opened.url, account: first) == [planA.version.rawValue])
}

@Test("a crash after seal, after rename, or during retention keeps a verified plan")
func crashesAroundThePointerKeepAVerifiedPlan() async throws {
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["dock"]))
  for halt in [DurableHalt.sealed, .renamed] {
    let opened = try OpenedStore.make()
    defer { opened.close() }
    let transport = FixtureTransport()
    await transport.prepare(older, account: account, profile: profile)
    let engine = SyncEngine(store: opened.store, transport: transport)
    try await opened.store.setActiveSession(account: account, profile: profile)
    _ = try await engine.sync(.foreground)
    await transport.prepare(newer, account: account, profile: profile)
    await opened.store.setHalt(halt)
    do {
      _ = try await engine.sync(.foreground)
      Issue.record("publish continued after \(halt)")
    } catch is InstallInterruption {}
    let reopened = PlanStore(root: opened.root, clock: opened.clock)
    #expect(try await reopened.installedPlan(for: account)?.version == older.version, "current after \(halt)")
  }
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let transport = FixtureTransport()
  await transport.prepare(older, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(newer, account: account, profile: profile)
  await opened.store.setHalt(.pruning)
  do {
    _ = try await engine.sync(.foreground)
    Issue.record("retention finished")
  } catch is InstallInterruption {}
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.installedPlan(for: account)?.version == newer.version)
  #expect(try generationVersions(url: opened.url, account: account).contains(older.version.rawValue))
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
  try await store.setActiveSession(account: other, profile: beta)
  try await store.setActiveSession(account: account, profile: alpha)
  await transport.failManifest(.unauthorized)
  await transport.releaseManifest()
  #expect(try await attempt.value == .discardedStaleActivation)
  await transport.prepare(fixture, account: account, profile: alpha)
  #expect(try await engine.sync(.foreground) == .unchanged(fixture.version))
}

@Test("a same-size digest mismatch is rejected and tampering does not become current")
func digestMismatchAndTamperingStayOutOfCurrent() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let profile = try requireProfile("alpha")
  let older = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  var bad = knownTrack
  let marker = Data("\"line1\":\"".utf8)
  let range = try #require(knownTrack.range(of: marker))
  bad[range.upperBound] = UInt8(ascii: "9")
  var newer = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  newer.artifacts["v/\(newer.version.rawValue)/track.json"] = bad
  let transport = FixtureTransport()
  await transport.prepare(older, account: account, profile: profile)
  let engine = SyncEngine(store: opened.store, transport: transport)
  try await opened.store.setActiveSession(account: account, profile: profile)
  _ = try await engine.sync(.foreground)
  await transport.prepare(newer, account: account, profile: profile)
  await opened.store.setHalt(.artifactWritten)
  var interrupted = false
  var outcome: SyncOutcome?
  do {
    outcome = try await engine.sync(.foreground)
  } catch is InstallInterruption {
    interrupted = true
  }
  #expect(!interrupted)
  #expect(outcome == .rejected(reason: "hash-mismatch:track", updateNeeded: true))
  #expect(try await opened.store.installedPlan(for: account)?.version == older.version)
  try await opened.store.setActiveSession(account: account, profile: profile)
  await opened.store.setHalt(nil)
  let clean = try publishedPlan(version: "20261203T120100Z", profile: profileBody(["reef"]))
  await transport.prepare(clean, account: account, profile: profile)
  await opened.store.setAfterSeal { staging in
    try? opened.root.write(Data(#"{"objects":[]}"#.utf8), to: "\(staging)/files/v/\(clean.version.rawValue)/track.json")
  }
  #expect(try await engine.sync(.timer) == .rejected(reason: "hash-mismatch:track", updateNeeded: true))
  #expect(try await opened.store.installedPlan(for: account)?.version == older.version)
  try await opened.store.setActiveSession(account: account, profile: profile)
  await opened.store.setAfterSeal(nil)
  #expect(try await engine.sync(.foreground) == .installed(clean.version))
  corruptTrack(in: opened.url, account: account, version: clean.version.rawValue)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  #expect(try await reopened.installedPlan(for: account)?.version == older.version)
  #expect(try await reopened.artifactBytes(account: account, named: "track") == knownTrack)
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
  let refreshed = profileBody(["reef"], removed: ["hidden"])
  await transport.prepare(fixture, account: account, profile: profile, body: refreshed)
  #expect(try await engine.sync(.timer) == .installed(fixture.version))
  if case .document(let document) = try await opened.store.servingSnapshot()?.profile {
    #expect(document.removedCuratedIDs == ["hidden"])
  } else {
    Issue.record("removed-curated refresh was not served")
  }
  corruptManifest(in: opened.url, account: account, version: fixture.version.rawValue, newest: true)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  if case .document(let document) = try await reopened.profile(account: account, profile: profile) {
    #expect(document.removedCuratedIDs == [])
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

private func corruptManifest(in root: URL, account: AccountID, version: String, newest: Bool = false) {
  let generations = root.appendingPathComponent(AccountLayout.generations(account))
  var target: String?
  if newest {
    let commits = root.appendingPathComponent(AccountLayout.commits(account))
    let names = (try? FileManager.default.contentsOfDirectory(atPath: commits.path))?.sorted() ?? []
    if let last = names.last,
      let data = try? Data(contentsOf: commits.appendingPathComponent(last)),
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

private func corruptTrack(in root: URL, account: AccountID, version: String) {
  let generations = root.appendingPathComponent(AccountLayout.generations(account))
  guard let names = try? FileManager.default.contentsOfDirectory(atPath: generations.path) else { return }
  for name in names {
    let manifestURL = generations.appendingPathComponent(name).appendingPathComponent("manifest.json")
    guard let data = try? Data(contentsOf: manifestURL),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      object["version"] as? String == version
    else { continue }
    let track = generations.appendingPathComponent(name).appendingPathComponent("files/v/\(version)/track.json")
    try? Data(#"{"objects":[]}"#.utf8).write(to: track)
  }
}
