import Foundation
@testable import OPDKit
import Testing

@Test("snap-synthetic-1 requires an update for missing track and recovers pending logs on restart")
func oldBuildRecoversAfterMissingTrack() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let account = try requireAccount("example")
  let profile = try requireProfile("primary")
  let scope = try outboxScope()
  let writer = OutboxWriter()
  let box = try await openBox(disk, writer, scope)
  let activation = try await disk.store.activation().token
  let transport = FixtureTransport()
  let engine = SyncEngine(store: disk.store, transport: transport)
  let current = try publishedPlan(version: "20261203T120000Z", profile: profileBody([], profile: "primary"))
  await transport.prepare(current, account: account, profile: profile)
  #expect(try await engine.sync(.foreground) == .installed(current.version, activation: activation))

  let shot = try await enqueuePair(box, scope)
  let saved = disk.url.appendingPathComponent(AccountLayout.planFile(account))
  let before = try Data(contentsOf: saved)
  var next = try publishedPlan(version: "20261203T120100Z", profile: current.profile)
  var manifest = try #require(try JSONSerialization.jsonObject(with: next.manifest) as? [String: Any])
  var artifacts = try #require(manifest["artifacts"] as? [String: Any])
  let removed = artifacts.removeValue(forKey: "track")
  try #require(removed != nil)
  manifest["artifacts"] = artifacts
  next.manifest = try JSONSerialization.data(withJSONObject: manifest)
  await transport.prepare(next, account: account, profile: profile)
  let result = try await engine.sync(.timer)
  #expect(result == .rejected(reason: "missing-field", updateNeeded: true, activation: activation))
  #expect(try await disk.store.readPlan(for: account, activation: activation) == nil)
  #expect(try Data(contentsOf: saved) == before)

  let cold = restarted(disk)
  let resumed = try await openBox(cold, writer, scope)
  let session = try await cold.store.activation().token
  let diagnostic = try #require(try await cold.store.diagnostic(for: account, activation: session))
  #expect(diagnostic.updateNeeded)
  #expect(diagnostic.reason == "missing-field")
  #expect(try await cold.store.readPlan(for: account, activation: session) == nil)
  #expect(try Data(contentsOf: saved) == before)
  let pending = try outboxRecords(cold)
  #expect(pending.count == 2)
  #expect(pending.allSatisfy { $0.group == shot && $0.scope == scope })
  #expect(await writer.sent.isEmpty)

  cold.clock.advance(by: 120)
  await transport.prepare(current, account: account, profile: profile)
  let retry = SyncEngine(store: cold.store, transport: transport)
  #expect(try await retry.sync(.foreground) == .unchanged(current.version, activation: session))
  #expect(try await cold.store.readPlan(for: account, activation: session)?.plan.version == current.version)
  #expect(try await resumed.drain() == 2)
  #expect(try await resumed.drain() == 0)
  let sent = await writer.sent
  let rating = try #require(pending.first { $0.id != shot })
  #expect(sent.map(\.id) == [shot, rating.id])
  #expect(sent.first?.action == localShot)
  let rated = try #require(sent.last)
  #expect(rated.action == .rating(stars: 4, obstruction: true, reference: "verified-" + shot.uuidString))
  #expect(try outboxRecords(cold).isEmpty)
}
