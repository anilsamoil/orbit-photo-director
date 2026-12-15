import Foundation
@testable import OPDKit
import Synchronization
import Testing

@Test("An old revision keeps its payload when the same deterministic key is reused")
func outboxSameKey() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let old = try outboxScope()
  let current = try outboxScope(revision: "3")
  let writer = OutboxWriter()
  let first = try await openBox(disk, writer, old)
  let prior = try await first.enqueue(localSkip, scope: old, source: privateSource, dedupeKey: "same")
  let refreshed = try await openBox(disk, writer, current, history: [old: superseded])
  let action = OutboxAction.skip(at: epoch, target: Data("new".utf8))
  let new = try await refreshed.enqueue(action, scope: current, source: .catalogue, dedupeKey: "same")
  #expect(prior != new)
  let restarted = try await openBox(restarted(disk), writer, current)
  let both = try outboxRecords(disk)
  #expect(both.count == 2)
  #expect(both.first { $0.id == prior }?.request?.action == localSkip)
  #expect(both.first { $0.id == new }?.request?.action == action)
  #expect(try await restarted.drain() == 1)
  #expect(await writer.sent.map(\.scope) == [current])
  let held = try #require(outboxRecords(disk).first)
  #expect(held.id == prior)
  #expect(held.scope == old)
  #expect(held.hold == .until(epoch.addingTimeInterval(7 * 86400)))
}

@Test("Expiry uses the first superseding advance, including missed revisions and signed-out reopening")
func outboxExpiry() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let old = try outboxScope()
  let next = try outboxScope(revision: "2")
  let later = try outboxScope(revision: "5")
  let writer = OutboxWriter()
  let box = try await openBox(disk, writer, old)
  _ = try await enqueuePair(box, old)
  let pre = try restoredCopy(disk, after: 8 * 86400)
  defer { pre.close() }
  disk.clock.advance(by: 86400)
  _ = try await openBox(disk, writer, next, history: [old: superseded])
  let post = try restoredCopy(disk, after: 7 * 86400)
  defer { post.close() }
  let laterAdvance = OutboxRevision.advanced(firstAt: disk.clock.now(), contributions: [], references: [])
  _ = try await openBox(disk, writer, later, history: [old: laterAdvance])
  disk.clock.advance(by: 6 * 86400 - 1)
  try await Outbox.sweep(store: disk.store)
  #expect(try outboxRecords(disk).count == 2)
  try await disk.store.clearActiveSession()
  disk.clock.advance(by: 1)
  try await Outbox.sweep(store: restarted(disk).store)
  #expect(try outboxRecords(disk).isEmpty)
  let omitted = try outboxScope("other")
  for copy in [pre, post] {
    let recovered = try await openBox(copy, writer, omitted, grants: [omitted], restored: true,
                                     history: [old: .expiry(epoch.addingTimeInterval(7 * 86400))])
    #expect(try outboxRecords(copy).isEmpty)
    #expect(try await recovered.drain() == 0)
  }
  #expect(await writer.sent.isEmpty)
}

@Test("Pre-hold restores expire at original enqueue plus 24 hours, including late results")
func outboxQuarantine() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let old = try outboxScope()
  let omitted = try outboxScope("other")
  let writer = OutboxWriter()
  let first = try await openBox(disk, writer, old)
  _ = try await enqueuePair(first, old)
  let fresh = try restoredCopy(disk, after: 86400)
  defer { fresh.close() }
  disk.clock.advance(by: 86400 - 1)
  let held = try await openBox(disk, writer, omitted, grants: [omitted], restored: true)
  #expect(try await held.list().isEmpty)
  #expect(try outboxRecords(disk).count == 2)
  #expect(try outboxRecords(disk).allSatisfy { $0.hold == .quarantine })
  disk.clock.advance(by: 1)
  _ = try await openBox(restarted(disk), writer, omitted, history: [old: .noAdvance])
  #expect(try outboxRecords(disk).isEmpty)
  _ = try await openBox(fresh, writer, omitted, restored: true)
  #expect(try outboxRecords(fresh).isEmpty)
  #expect(await writer.sent.isEmpty)
}

@Test("A verified no-advance survives missing lookups until an authoritative deadline arrives")
func outboxNoAdvance() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let old = try outboxScope()
  let omitted = try outboxScope("other")
  let writer = OutboxWriter()
  let first = try await openBox(disk, writer, old)
  _ = try await enqueuePair(first, old)
  _ = try await openBox(disk, writer, omitted, grants: [omitted], restored: true,
                        history: [old: .noAdvance])
  disk.clock.advance(by: 3 * 86400)
  let awaiting = try await openBox(restarted(disk), writer, omitted, restored: true)
  #expect(try await awaiting.drain() == 0)
  #expect(try outboxRecords(disk).count == 2)
  #expect(try outboxRecords(disk).allSatisfy { $0.hold == .noAdvance })
  let late = try restoredCopy(disk, after: 6 * 86400)
  defer { late.close() }
  let deadline = epoch.addingTimeInterval(7 * 86400)
  _ = try await openBox(disk, writer, omitted, history: [old: .expiry(deadline)])
  #expect(try outboxRecords(disk).allSatisfy { $0.hold == .until(deadline) })
  _ = try await openBox(late, writer, omitted, restored: true, history: [old: .expiry(deadline)])
  #expect(try outboxRecords(late).isEmpty)
  #expect(await writer.sent.isEmpty)
}

@Test("A missing or future group timestamp cannot extend restore quarantine")
func outboxInvalidTimestamp() async throws {
  for timestamp in [nil, epoch.addingTimeInterval(1)] as [Date?] {
    let disk = try OpenedStore.make()
    defer { disk.close() }
    let old = try outboxScope()
    let omitted = try outboxScope("other")
    let writer = OutboxWriter()
    let box = try await openBox(disk, writer, old)
    _ = try await enqueuePair(box, old)
    let row = try #require(outboxRecords(disk).first)
    let damaged = OutboxEntry(scope: row.scope, id: row.id, group: row.group,
                              firstEnqueue: timestamp, request: row.request)
    try disk.root.write(JSONEncoder().encode(damaged), to: row.address.path())
    _ = try await openBox(disk, writer, omitted, grants: [omitted], restored: true)
    #expect(try outboxRecords(disk).isEmpty)
  }
}

@Test("Count and encoded-byte budgets evict whole oldest groups across the installation")
func outboxBudget() async throws {
  for useBytes in [false, true] {
    let disk = try OpenedStore.make()
    defer { disk.close() }
    let a = try outboxScope()
    let b = try outboxScope("other", account: "next")
    let current = try outboxScope("primary", account: "next")
    let writer = OutboxWriter()
    let first = try await openBox(disk, writer, a)
    let oldest = try await enqueuePair(first, a)
    let second = try await openBox(disk, writer, outboxScope("other"), grants: [outboxScope("other")],
                                   restored: true)
    #expect(try await second.diagnostics().held == 2)
    disk.clock.advance(by: 1)
    let different = try await openBox(disk, writer, b)
    let survivor = try await enqueuePair(different, b)
    let records = try outboxRecords(disk).filter { $0.group == survivor }
    let bytes = try records.reduce(0) { try $0 + JSONEncoder().encode($1).count }
    let budget = OutboxBudget(count: useBytes ? 200 : 3, bytes: useBytes ? bytes + 64 : 100000)
    let active = try await openBox(disk, writer, current, grants: [current], restored: true,
                                   history: [b: .expiry(epoch.addingTimeInterval(7 * 86400))], budget: budget)
    let remaining = try outboxRecords(disk)
    #expect(!remaining.contains { $0.group == oldest })
    #expect(remaining.count == 2)
    #expect(remaining.allSatisfy { $0.group == survivor })
    try await active.enqueue(localSkip, scope: current, source: .catalogue)
    #expect(try await active.drain() == 1)
    #expect(await writer.sent.count == 1)
    #expect(try outboxRecords(disk).count == 2)
  }
}

@Test("Disk exhaustion reclaims held data, then refuses a new write without losing recoverable files")
func outboxStoragePressure() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let old = try outboxScope()
  let current = try outboxScope(revision: "2")
  let writer = OutboxWriter()
  let first = try await openBox(disk, writer, old)
  _ = try await enqueuePair(first, old)
  let box = try await openBox(disk, writer, current, history: [old: superseded])
  try await box.enqueue(localSkip, scope: current, source: .catalogue)
  await writer.set(.reject)
  #expect(try await box.drain() == 0)
  let pending = try await box.enqueue(localSkip, scope: current, source: .catalogue)
  let full = Mutex(true)
  disk.root.probe.set { event in
    if case .bytes(let path) = event, path.contains("/pending/"),
       full.withLock({ let fail = $0; $0 = false; return fail }) { throw StoreFailure.io("nospc") }
  }
  try await box.enqueue(localSkip, scope: current, source: .catalogue)
  #expect(try outboxRecords(disk).count == 3)
  #expect(try outboxRecords(disk).allSatisfy { $0.scope == current })
  full.withLock { $0 = true }
  await #expect(throws: OutboxFailure.unsaved) {
    try await box.enqueue(localSkip, scope: current, source: .catalogue)
  }
  disk.root.probe.set(nil)
  #expect(try outboxRecords(disk).contains { $0.id == pending })
  #expect(try await box.diagnostics().rejected == 1)
  #expect(try await box.drain() == 2)
}

@Test("Reclaim one complete group even when no new journal bytes can be allocated")
func outboxNoScratchSpace() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let old = try outboxScope()
  let fresh = try outboxScope(revision: "2")
  let first = try await openBox(disk, writer, old)
  _ = try await enqueuePair(first, old)
  let current = try await openBox(disk, writer, fresh, history: [old: superseded])
  let blocked = Mutex(true)
  disk.root.probe.set {
    if case .bytes = $0, blocked.withLock({ $0 }) { throw StoreFailure.io("nospc") }
    if case .beforeRemove = $0 { blocked.withLock { $0 = false } }
  }
  let admitted = try? await current.enqueue(localSkip, scope: fresh, source: .catalogue)
  disk.root.probe.set(nil)
  #expect(admitted != nil)
  let records = try outboxRecords(disk)
  #expect(records.count == 1)
  #expect(records.first?.scope == fresh)
}

@Test("A malformed backup timestamp cannot block cleanup of an unverified group")
func outboxDamagedEnqueueTime() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let old = try outboxScope()
  let other = try outboxScope("other")
  let first = try await openBox(disk, writer, old)
  _ = try await enqueuePair(first, old)
  let row = try #require(outboxRecords(disk).first)
  let path = try row.address.path()
  var object = try #require(JSONSerialization.jsonObject(with: disk.root.read(path)) as? [String: Any])
  object["firstEnqueue"] = "unreadable"
  try disk.root.write(JSONSerialization.data(withJSONObject: object), to: path)
  let restored = try? await openBox(disk, writer, other, grants: [other], restored: true)
  #expect(restored != nil)
  #expect(try outboxRecords(disk).isEmpty)
}

@Test("Tied first enqueue times order whole groups by stable opaque ID")
func outboxStableEviction() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let old = try outboxScope()
  let fresh = try outboxScope(revision: "2")
  let first = try await openBox(disk, writer, old)
  let a = try await enqueuePair(first, old)
  let b = try await enqueuePair(first, old)
  _ = try await openBox(disk, writer, fresh, history: [old: superseded],
                        budget: OutboxBudget(count: 2, bytes: 100000))
  let groups = try outboxRecords(disk).map { $0.group.uuidString }
  #expect(groups.count == 2)
  #expect(Set(groups) == [max(a.uuidString, b.uuidString)])
}
