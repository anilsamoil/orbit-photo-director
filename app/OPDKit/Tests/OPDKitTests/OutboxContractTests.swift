import Foundation
@testable import OPDKit
import Synchronization
import Testing

@Test("A fresh revision rejects enqueue against another account, profile or previous revision")
func outboxBinding() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let active = try outboxScope(revision: "3")
  let other = try outboxScope("other")
  let box = try await openBox(disk, writer, active, grants: [active, other])
  for wrong in [try outboxScope(), other, try outboxScope(account: "other", revision: "3")] {
    await #expect(throws: OutboxFailure.inactive) {
      try await box.enqueue(localSkip, scope: wrong, source: .catalogue)
    }
    await #expect(throws: OutboxFailure.inactive) {
      try await box.rate(.verified(reference: "record", scope: wrong, source: privateSource), stars: 2)
    }
  }
  #expect(try outboxRecords(disk).isEmpty)
}

@Test("Late source invalidation cleans a previously held group without extending its deadline")
func outboxHeldInvalidation() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let old = try outboxScope()
  let fresh = try outboxScope(revision: "2")
  let advanced = try outboxScope(revision: "6")
  let original = try await openBox(disk, writer, old)
  _ = try await enqueuePair(original, old)
  _ = try await openBox(disk, writer, fresh, history: [old: superseded])
  disk.clock.advance(by: 86400)
  let invalidation = OutboxRevision.advanced(firstAt: disk.clock.now(),
                                             contributions: ["revision-source"], references: [])
  let validated = try await openBox(restarted(disk), writer, advanced, history: [old: invalidation])
  let entries = try outboxRecords(disk)
  #expect(entries.count == 2)
  #expect(entries.allSatisfy { $0.request == nil && $0.retained != nil })
  #expect(entries.allSatisfy { $0.hold == .until(epoch.addingTimeInterval(7 * 86400)) })
  #expect(try await validated.drain() == 0)
}

@Test("A late rating inherits the Shoot enqueue time and cannot outlive its quarantine")
func outboxFirstEnqueue() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let old = try outboxScope()
  let original = try await openBox(disk, writer, old)
  let shoot = try await original.enqueue(localShot, scope: old, source: .catalogue)
  disk.clock.advance(by: 23 * 3600)
  try await original.rate(.queued(shoot), stars: 3)
  await writer.set(.valid, .retry)
  #expect(try await original.drain() == 1)
  let next = try outboxScope("other")
  let restore = try restoredCopy(disk)
  defer { restore.close() }
  _ = try await openBox(restore, writer, next, restored: true)
  let rating = try #require(outboxRecords(restore).first)
  #expect(rating.firstEnqueue == epoch)
  #expect(rating.hold == .quarantine)
  restore.clock.advance(by: 3600)
  try await Outbox.sweep(store: restore.store)
  #expect(try outboxRecords(restore).isEmpty)
}

@Test("Protected storage unavailability defers work before touching the installation")
func outboxProtectBeforeAccess() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let scope = try outboxScope()
  let box = try await openBox(disk, writer, scope)
  try await box.enqueue(localSkip, scope: scope, source: .catalogue)
  let touched = Mutex(false)
  disk.root.probe.set { _ in touched.withLock { $0 = true } }
  disk.gate.set(false)
  await #expect(throws: OutboxFailure.unavailable) { try await box.drain() }
  #expect(!touched.withLock { $0 })
  #expect(await writer.sent.isEmpty)
}
