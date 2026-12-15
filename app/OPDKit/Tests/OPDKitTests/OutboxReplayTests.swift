import Foundation
@testable import OPDKit
import Synchronization
import Testing

@Test("A full disk during Shoot settlement can reclaim a disjoint expired group, even across another stop")
func outboxReplayPressure() async throws {
  for interruptReclaim in [false, true] {
    let disk = try OpenedStore.make()
    defer { disk.close() }
    let writer = OutboxWriter()
    let old = try outboxScope()
    let fresh = try outboxScope(revision: "2")
    let first = try await openBox(disk, writer, old)
    _ = try await enqueuePair(first, old)
    let current = try await openBox(disk, writer, fresh, history: [old: superseded])
    let live = try await enqueuePair(current, fresh)
    let full = Mutex(false)
    disk.root.probe.set {
      if case .afterRename("outbox/transition.json") = $0 { full.withLock { $0 = true } }
      if case .bytes = $0, full.withLock({ $0 }) { throw StoreFailure.io("nospc") }
      if interruptReclaim, case .afterRename("outbox/.reclaim") = $0 { throw StoreFailure.io("stop") }
      if case .beforeRemove = $0 { full.withLock { $0 = false } }
    }
    await #expect(throws: StoreFailure.io("nospc")) { try await current.drain() }
    disk.clock.advance(by: 7 * 86400)
    if interruptReclaim {
      await #expect(throws: StoreFailure.io("stop")) { try await Outbox.sweep(store: disk.store) }
      #expect(try disk.root.exists("outbox/.reclaim"))
      #expect(try disk.root.exists("outbox/transition.json"))
    }
    let saved = try? await current.enqueue(localSkip, scope: fresh, source: .catalogue)
    disk.root.probe.set(nil)
    #expect(saved != nil)
    #expect(try !disk.root.exists("outbox/transition.json"))
    #expect(try !disk.root.exists("outbox/.reclaim"))
    let rows = try outboxRecords(disk)
    #expect(rows.count == 2)
    #expect(rows.allSatisfy { $0.scope == fresh })
    #expect(rows.contains { $0.group == live && $0.dispatchable })
    let resumed = try await openBox(restarted(disk), writer, fresh)
    #expect(try await resumed.drain() == 2)
    #expect(await writer.sent.count == 3)
  }
}

@Test("A durable rating reference is not rewritten during replay on a full disk")
func outboxReplaySyncedReference() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let scope = try outboxScope()
  let box = try await openBox(disk, writer, scope)
  let shot = try await enqueuePair(box, scope)
  let parent = try #require(outboxRecords(disk).first { $0.id == shot }).address.path()
  disk.root.probe.set {
    if $0 == .beforeRemove(parent) { throw StoreFailure.io("stop") }
  }
  await #expect(throws: StoreFailure.io("stop")) { try await box.drain() }
  disk.root.probe.set {
    if case .bytes = $0 { throw StoreFailure.io("nospc") }
  }
  let reopened = try? await box.list()
  disk.root.probe.set(nil)
  #expect(reopened?.count == 1)
  #expect(try !disk.root.exists(parent))
  #expect(try await box.drain() == 1)
  #expect(await writer.sent.count == 2)
}

@Test("Recovery never reclaims the older group currently being redacted in the journal")
func outboxReplayProtectsOwner() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let original = try outboxScope()
  let first = try await openBox(disk, writer, original)
  let protected = try await enqueuePair(first, original)
  _ = try await openBox(disk, writer, outboxScope(revision: "2"), history: [original: superseded])
  disk.clock.advance(by: 1)
  let other = try outboxScope(account: "other")
  let independent = try await openBox(disk, writer, other)
  _ = try await enqueuePair(independent, other)
  _ = try await openBox(disk, writer, outboxScope(account: "other", revision: "2"),
                        history: [other: superseded])
  let invalidation = OutboxRevision.advanced(firstAt: epoch, contributions: ["revision-source"], references: [])
  let full = Mutex(false)
  disk.root.probe.set {
    if case .afterRename("outbox/transition.json") = $0 { full.withLock { $0 = true } }
    if case .bytes = $0, full.withLock({ $0 }) { throw StoreFailure.io("nospc") }
    if case .beforeRemove = $0 { full.withLock { $0 = false } }
  }
  await #expect(throws: StoreFailure.io("nospc")) {
    try await openBox(disk, writer, outboxScope(revision: "3"), history: [original: invalidation])
  }
  try await Outbox.sweep(store: disk.store)
  disk.root.probe.set(nil)
  let held = try outboxRecords(disk)
  #expect(held.count == 2)
  #expect(held.allSatisfy { $0.group == protected && $0.request == nil && $0.retained != nil })
  #expect(try !disk.root.exists("outbox/transition.json"))
}
