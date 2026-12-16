import Foundation
@testable import OPDKit
import Synchronization
import Testing

@Test("An expired group can free space for a fresh action without allocating a removal journal")
func outboxExpiryOnFullDisk() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let old = try outboxScope()
  let fresh = try outboxScope(revision: "2")
  let first = try await openBox(disk, writer, old)
  _ = try await enqueuePair(first, old)
  let current = try await openBox(disk, writer, fresh, history: [old: superseded])
  try await current.enqueue(localSkip, scope: fresh, source: privateSource)
  disk.clock.advance(by: 7 * 86400)
  let full = Mutex(true)
  disk.root.probe.set {
    if case .bytes = $0, full.withLock({ $0 }) { throw StoreFailure.io("nospc") }
    if case .beforeRemove = $0 { full.withLock { $0 = false } }
  }
  let admitted = try? await current.enqueue(localSkip, scope: fresh, source: .catalogue)
  disk.root.probe.set(nil)
  #expect(admitted != nil)
  let records = try outboxRecords(disk)
  #expect(records.count == 2)
  #expect(records.allSatisfy { $0.scope == fresh })
  #expect(try await current.drain() == 2)
}

@Test("A newly advanced grant requires complete revision cleanup before outbox access")
func outboxRequiresHistory() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let old = try outboxScope()
  let fresh = try outboxScope(revision: "3")
  let first = try await openBox(disk, writer, old)
  _ = try await enqueuePair(first, old)
  await #expect(throws: OutboxFailure.invalid) { try await openBox(disk, writer, fresh) }
  #expect(try outboxRecords(disk).count == 2)
  #expect(await writer.sent.isEmpty)
  _ = try await openBox(disk, writer, fresh, history: [old: superseded])
  let current = try await openBox(restarted(disk), writer, fresh)
  #expect(try await current.diagnostics().held == 2)
  let newer = try outboxScope(revision: "4")
  await #expect(throws: OutboxFailure.invalid) { try await openBox(disk, writer, newer) }
}

@Test("An unrelated unreadable action cannot prevent confirmed account erasure")
func outboxErasesBeforeUnrelatedDecode() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let affected = try outboxScope(account: "second")
  let other = try outboxScope(account: "first")
  let active = try await openBox(disk, writer, affected)
  _ = try await enqueuePair(active, affected)
  let control = try await openBox(disk, writer, other)
  try await control.enqueue(localSkip, scope: other, source: .catalogue)
  let all = try outboxRecords(disk)
  let damaged = try #require(all.first { $0.scope == other }).address.path()
  let broken = Data("unreadable".utf8)
  try disk.root.write(broken, to: damaged)
  let erased: Void? = try? await Outbox.erase(.account(requireAccount(affected.account)), store: disk.store)
  #expect(erased != nil)
  for item in all where item.scope == affected {
    #expect(try !disk.root.exists(item.address.path()))
  }
  #expect(try disk.root.read(damaged) == broken)
}
