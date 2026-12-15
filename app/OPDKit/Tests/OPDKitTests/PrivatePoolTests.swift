import Foundation
@testable import OPDKit
import Testing

private let tick = "20261203T120000Z"
private let poolKey = "profiles/alpha/ios_passes"
private let poolBytes = Data(#"[{"id":"example"}]"#.utf8)

private func pool(
  version: String = tick, owner: String = "alpha", logical: String = "ios_passes",
  override: String? = nil, body: Data = poolBytes
) throws -> PublishedFixture {
  var fixture = try publishedPlan(version: version, profile: profileBody([]))
  var object = try #require(try JSONSerialization.jsonObject(with: fixture.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  func entry(_ path: String, _ bytes: Data) -> [String: Any] {
    fixture.artifacts[path] = bytes
    return ["path": path, "bytes": bytes.count, "sha256": SHA256.hex(of: bytes)]
  }
  let path = override ?? "v/\(version)/private/\(owner)/ios_passes.json"
  artifacts["profiles"] = [owner: [logical: entry(path, body)]]
  artifacts["ios_passes"] = entry("v/\(version)/ios_passes.json", Data("[]".utf8))
  object["artifacts"] = artifacts
  fixture.manifest = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  fixture.paths = fixture.artifacts.keys.sorted()
  return fixture
}

@Test func privatePoolMatchesTheProducer() throws {
  for name in ["a", "2nd-profile", String(repeating: "a", count: 32)] {
    let fixture = try pool(owner: name)
    let parsed = try? PlanManifestParser.parse(fixture.manifest)
    #expect(parsed?.artifacts.first { $0.key == "profiles/\(name)/ios_passes" }?.path == "v/\(tick)/private/\(name)/ios_passes.json")
    #expect(parsed?.artifacts.first { $0.key == "ios_passes" }?.path == "v/\(tick)/ios_passes.json")
  }
}

@Test func privatePoolRejectsNonProducerNames() throws {
  for name in ["Alpha", "a_b", "-alpha", String(repeating: "a", count: 33)] {
    let fixture = try pool(owner: name)
    #expect(throws: PlanRejection.unreadable("bad-artifact-path:profiles/\(name)/ios_passes")) {
      try PlanManifestParser.parse(fixture.manifest)
    }
  }
}

@Test func privatePoolBindsThePath() throws {
  for path in [
    "v/\(tick)/private/beta/ios_passes.json", "v/20261203T130000Z/private/alpha/ios_passes.json",
    "v/\(tick)/private/alpha/passes.json", "v/\(tick)/private/%61lpha/ios_passes.json",
    "v/\(tick)/private/alpha/../beta/ios_passes.json", "v/\(tick)/private/alpha/ios_passes.json?x",
    "v/\(tick)/private/alpha/ios_passes.json\0", "v/\(tick)/alpha.json", "v/\(tick)/ios_passes.json",
  ] {
    let fixture = try pool(override: path)
    #expect(throws: PlanRejection.unreadable("bad-artifact-path:\(poolKey)")) {
      try PlanManifestParser.parse(fixture.manifest)
    }
  }
}

@Test func privatePoolRequiresItsOwnKey() throws {
  let fixture = try pool(logical: "passes")
  #expect(throws: PlanRejection.unreadable("bad-artifact-path:profiles/alpha/passes")) {
    try PlanManifestParser.parse(fixture.manifest)
  }
  let alias = try pool(logical: "IOS_PASSES", override: "v/\(tick)/other.json")
  #expect(throws: PlanRejection.unreadable("alias:profiles/alpha/IOS_PASSES")) {
    try PlanManifestParser.parse(alias.manifest)
  }
}

@Test func privatePoolInstallsAndReopens() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let source = try pool()
  let transport = FixtureTransport()
  await transport.prepare(source, account: account, profile: alpha)
  let engine = SyncEngine(store: opened.store, transport: transport)
  let session = try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  let result = try await engine.sync(.foreground)
  #expect(result == .installed(source.version, activation: session.token))
  guard case .installed = result else { return }
  #expect(try await engine.sync(.timer) == .unchanged(source.version, activation: session.token))
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  let activated = try await reopened.setActiveSession(account: account, profile: alpha, revision: "1")
  let read = try #require(try await reopened.readPlan(for: account, activation: activated.token))
  #expect(read.artifacts[poolKey] == poolBytes)
  #expect(read.artifacts["ios_passes"] == Data("[]".utf8))
  #expect(read.plan.artifactSHA256[poolKey] == SHA256.hex(of: poolBytes))
  #expect(try PlanManifestParser.parse(read.plan.manifestBytes).artifacts.count == 9)
  #expect(try await reopened.versionFloor(for: account, activation: activated.token) == source.version)
  _ = try await reopened.clearActiveSession()
  #expect(try opened.root.exists(AccountLayout.planFile(account)) == false)
}

@Test func privatePoolNeverFetchesAnotherOwner() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let source = try pool(owner: "beta")
  let transport = FixtureTransport()
  await transport.prepare(source, account: account, profile: alpha)
  let engine = SyncEngine(store: opened.store, transport: transport)
  let session = try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  #expect(try await engine.sync(.timer) == .rejected(reason: "private-profile", updateNeeded: true, activation: session.token))
  #expect((await transport.counts()).artifact == 0)
  #expect(try await opened.store.readPlan(for: account, activation: session.token) == nil)
}

@Test func privatePoolRejectsOldFlatAlias() throws {
  let flat = try pool(logical: "notes", override: "v/\(tick)/ios_passes_alpha.json")
  #expect(throws: PlanRejection.unreadable("bad-artifact-path:profiles/alpha/notes")) {
    try PlanManifestParser.parse(flat.manifest)
  }
}

@Test func privatePoolRequiresStrictArray() throws {
  for bad in ["{}", "[1,]", #"[{"id":"a","id":"b"}]"#] {
    #expect(throws: PlanRejection.unreadable("unreadable-artifact:\(poolKey)")) {
      try PlanManifestParser.validate(key: poolKey, data: Data(bad.utf8))
    }
  }
}

@Test func privatePoolPreservesLastGoodBytes() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let source = try pool()
  let transport = FixtureTransport()
  await transport.prepare(source, account: account, profile: alpha)
  let engine = SyncEngine(store: opened.store, transport: transport)
  let session = try await opened.store.setActiveSession(account: account, profile: alpha, revision: "1")
  #expect(try await engine.sync(.foreground) == .installed(source.version, activation: session.token))
  let original = try opened.root.read(AccountLayout.planFile(account))
  let next = "20261203T130000Z"
  let path = "v/\(next)/private/alpha/ios_passes.json"
  var update = try pool(version: next, body: Data("[123]".utf8))
  await transport.prepare(update, account: account, profile: alpha)
  await #expect(throws: InstallInterruption.self) {
    try await engine.perform(.timer, stopAfter: .artifact(path))
  }
  #expect(try opened.root.read(AccountLayout.planFile(account)) == original)
  update.artifacts[path] = Data("[321]".utf8)
  await transport.prepare(update, account: account, profile: alpha)
  #expect(try await engine.sync(.foreground) == .rejected(reason: "private-profile", updateNeeded: true, activation: session.token))
  #expect(try opened.root.read(AccountLayout.planFile(account)) == original)
  let diagnostic = try await opened.store.diagnostic(for: account, activation: session.token)
  #expect(diagnostic?.reason == "private-profile")
  #expect(try await opened.store.readPlan(for: account, activation: session.token)?.artifacts[poolKey] == poolBytes)
}

@Test func privatePoolFollowsRevisionAndRemoval() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let store = opened.store
  let source = try pool()
  let transport = FixtureTransport()
  await transport.prepare(source, account: account, profile: alpha)
  let engine = SyncEngine(store: store, transport: transport)
  let first = try await store.setActiveSession(account: account, profile: alpha, revision: "1")
  #expect(try await engine.sync(.foreground) == .installed(source.version, activation: first.token))
  try await store.setOwnProfiles([alpha: "2"], activation: first.token)
  let second = try await store.activation()
  #expect(try await store.readPlan(for: account, activation: second.token) == nil)
  let newer = try pool(version: "20261203T130000Z", body: Data("[]".utf8))
  await transport.prepare(newer, account: account, profile: alpha)
  #expect(try await engine.sync(.foreground) == .installed(newer.version, activation: second.token))
  await transport.prepare(source, account: account, profile: alpha)
  #expect(try await engine.sync(.timer) == .rejected(reason: "older-version", updateNeeded: false, activation: second.token))
  #expect(try await store.readPlan(for: account, activation: second.token)?.artifacts[poolKey] == Data("[]".utf8))
  try await store.setOwnProfiles([:], activation: second.token)
  let closed = try await store.activation()
  #expect(closed.profileID == nil)
  #expect(try await store.readPlan(for: account, activation: closed.token) == nil)
  #expect(try await engine.sync(.foreground) == .noActiveSession)
  let reopened = PlanStore(root: opened.root, clock: opened.clock)
  let denied = try await reopened.setActiveSession(account: account, profile: alpha, revision: "2")
  #expect(try await reopened.readPlan(for: account, activation: denied.token) == nil)
}

private actor PoolTransport: PlanTransport {
  let source: PublishedFixture
  let change: @Sendable (String) async throws -> Void
  var requested = [String]()
  init(_ source: PublishedFixture, change: @escaping @Sendable (String) async throws -> Void) {
    self.source = source
    self.change = change
  }
  func manifest(for account: AccountID) async throws -> Data { source.manifest }
  func artifact(for account: AccountID, path: String) async throws -> Data {
    requested.append(path)
    try await change(path)
    return try #require(source.artifacts[path])
  }
  func profileState(for account: AccountID, profile: ProfileID) async throws -> Data {
    requested.append("profile")
    return source.profile
  }
}

@Test func privatePoolRequiresLiveActivationAtDispatch() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let store = opened.store
  let session = try await store.setActiveSession(account: account, profile: alpha, revision: "1")
  let replacement = PlanStore(root: opened.root, clock: opened.clock)
  let transport = PoolTransport(try pool()) { path in
    if path == "v/\(tick)/passes.json" {
      try await replacement.setActiveSession(account: account, profile: alpha, revision: "1")
    }
  }
  let engine = SyncEngine(store: store, transport: transport)
  let result = try await engine.sync(.foreground)
  let paths = await transport.requested
  #expect(!paths.contains("v/\(tick)/private/alpha/ios_passes.json"))
  #expect(result == .discardedStaleActivation(activation: session.token))
  #expect(try opened.root.exists(AccountLayout.planFile(account)) == false)
}

@Test func privatePoolStopsAfterRevokedResponse() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let store = opened.store
  let session = try await store.setActiveSession(account: account, profile: alpha, revision: "1")
  let transport = PoolTransport(try pool()) { path in
    if path == "v/\(tick)/private/alpha/ios_passes.json" {
      try await store.setOwnProfiles([:], activation: session.token)
    }
  }
  let engine = SyncEngine(store: store, transport: transport)
  #expect(try await engine.sync(.foreground) == .discardedStaleActivation(activation: session.token))
  let paths = await transport.requested
  #expect(paths.last == "v/\(tick)/private/alpha/ios_passes.json")
  #expect(!paths.contains("profile"))
  #expect(try opened.root.exists(AccountLayout.planFile(account)) == false)
}

private func privateSeal(account: AccountID, source: PublishedFixture, duplicate: Bool = false) throws -> Data {
  var bodies = try source.paths.map { ($0, try #require(source.artifacts[$0])) }
  if duplicate { bodies.append(try #require(bodies.first)) }
  return try PlanCodec.file(
    account: account.rawValue, profile: "alpha", revision: "1", removals: [], floor: tick,
    payload: PlanCodec.payload(manifest: source.manifest, profile: source.profile, artifacts: bodies)
  )
}

@Test func privatePoolChecksColdIndex() throws {
  let account = try requireAccount("acct")
  let foreign = try privateSeal(account: account, source: pool(owner: "beta"))
  let malformed = try privateSeal(account: account, source: pool(body: Data("{}".utf8)))
  let duplicated = try privateSeal(account: account, source: pool(), duplicate: true)
  #expect(try PlanCodec.decode(foreign, account: account) == nil)
  #expect(try PlanCodec.decode(malformed, account: account) == nil)
  #expect(try PlanCodec.decode(duplicated, account: account) == nil)
}

@Test func privatePoolRejectsPublicDescriptorSwaps() throws {
  let fixture = try pool()
  var object = try #require(try JSONSerialization.jsonObject(with: fixture.manifest) as? [String: Any])
  var artifacts = try #require(object["artifacts"] as? [String: Any])
  var descriptor = try #require(artifacts.removeValue(forKey: "ios_passes") as? [String: Any])
  descriptor["path"] = "v/\(tick)/other.json"
  for (key, reason) in [("ios_passes", "bad-artifact-path:ios_passes"), ("IOS_PASSES", "alias:IOS_PASSES")] {
    artifacts[key] = descriptor
    object["artifacts"] = artifacts
    let encoded = try JSONSerialization.data(withJSONObject: object)
    #expect(throws: PlanRejection.unreadable(reason)) { try PlanManifestParser.parse(encoded) }
    artifacts[key] = nil
  }
  descriptor["path"] = "v/\(tick)/ios_passes.json"
  artifacts["other"] = descriptor
  object["artifacts"] = artifacts
  let encoded = try JSONSerialization.data(withJSONObject: object)
  #expect(throws: PlanRejection.unreadable("bad-artifact-path:other")) { try PlanManifestParser.parse(encoded) }
}

@Test func privatePoolAdmissionCannotPublishForAnotherGrant() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let beta = try requireProfile("beta")
  let store = opened.store
  let first = try await store.setActiveSession(account: account, profile: alpha, revision: "1")
  try await store.setOwnProfiles([alpha: "1", beta: "1"], activation: first.token)
  guard case .started(let attempt, let token, _, _, let revision) = try await store.admitSync() else {
    Issue.record("missing admission")
    return
  }
  let source = try pool(owner: "beta")
  let outcome = try await store.publish(attempt: attempt, activation: token, account: account,
    profile: beta, revision: revision, manifestBytes: source.manifest,
    artifacts: source.artifacts, profileBody: source.profile)
  #expect(outcome == .staleActivation)
  #expect(try opened.root.exists(AccountLayout.planFile(account)) == false)
}

@Test func privatePoolChecksBeforeProfileFetch() async throws {
  let opened = try OpenedStore.make()
  defer { opened.close() }
  let account = try requireAccount("acct")
  let alpha = try requireProfile("alpha")
  let store = opened.store
  let session = try await store.setActiveSession(account: account, profile: alpha, revision: "1")
  let source = try pool()
  let transport = PoolTransport(source) { path in
    if path == source.paths.last {
      try await store.setOwnProfiles([alpha: "2"], activation: session.token)
    }
  }
  let engine = SyncEngine(store: store, transport: transport)
  #expect(try await engine.sync(.foreground) == .discardedStaleActivation(activation: session.token))
  let paths = await transport.requested
  #expect(paths == source.paths)
}
