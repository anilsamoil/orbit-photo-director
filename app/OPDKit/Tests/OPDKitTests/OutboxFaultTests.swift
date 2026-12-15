import Foundation
@testable import OPDKit
import Synchronization
import Testing

@Test("Every interrupted atomic write retains earlier durable actions")
func outboxWriteStops() async throws {
  for step in 0..<7 {
    let disk = try OpenedStore.make()
    defer { disk.close() }
    let scope = try outboxScope()
    let writer = OutboxWriter()
    let box = try await openBox(disk, writer, scope)
    let original = try await box.enqueue(localSkip, scope: scope, source: privateSource)
    disk.root.probe.set { event in
      let path: String
      switch (step, event) {
      case (0, .protect(let file)), (1, .bytes(let file)), (2, .syncedFile(let file)),
           (3, .beforeRename(let file)), (4, .beforeDirectorySync(let file)),
           (5, .syncedDirectory(let file)), (6, .afterRename(let file)):
        path = file
      default: return
      }
      if path.contains("/pending/") { throw StoreFailure.io("interruption") }
    }
    await #expect(throws: StoreFailure.io("interruption")) {
      try await box.enqueue(localSkip, scope: scope, source: .catalogue)
    }
    disk.root.probe.set(nil)
    let after = try await openBox(restarted(disk), writer, scope)
    let pending = try await after.list()
    #expect(pending.contains { $0.id == original })
    #expect(pending.count == (step < 4 ? 1 : 2))
    #expect(try await after.drain() == pending.count)
  }
}

@Test("Interruptions before and after rating reference persistence recover in the right order")
func outboxReferenceStops() async throws {
  let journal = "outbox/transition.json"
  for step in 0..<5 {
    let disk = try OpenedStore.make()
    defer { disk.close() }
    let scope = try outboxScope()
    let writer = OutboxWriter()
    let box = try await openBox(disk, writer, scope)
    let shoot = try await enqueuePair(box, scope)
    let pair = try outboxRecords(disk)
    let parent = try #require(pair.first { $0.id == shoot }).address.path()
    let rating = try #require(pair.first { $0.id != shoot }).address.path()
    let stop: [DiskEvent] = [
      .beforeRename(journal), .afterRename(journal), .afterRename(rating),
      .beforeRemove(parent), .beforeRemove(journal),
    ]
    disk.root.probe.set { if $0 == stop[step] { throw StoreFailure.io("interruption") } }
    await #expect(throws: StoreFailure.io("interruption")) { try await box.drain() }
    disk.root.probe.set(nil)
    if step == 3 {
      let linked = try JSONDecoder().decode(OutboxEntry.self, from: disk.root.read(rating))
      #expect(linked.dispatchable)
      #expect(try disk.root.exists(parent))
    }
    let after = try await openBox(restarted(disk), writer, scope)
    let pending = try await after.list()
    #expect(pending.count == (step == 0 ? 2 : 1))
    #expect(try await after.drain() == pending.count)
    let sent = await writer.sent
    #expect(sent.filter { $0.id == shoot }.count == (step == 0 ? 2 : 1))
    #expect(sent.last?.action == .rating(stars: 4, obstruction: true, reference: "verified-" + shoot.uuidString))
    #expect(await writer.records[scope]?.count == 2)
    #expect(try !disk.root.exists(journal))
  }
}

@Test("An interrupted rejection is kept once and never retried")
func outboxRejectedStop() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let writer = OutboxWriter()
  let box = try await openBox(disk, writer, scope)
  try await box.enqueue(localSkip, scope: scope, source: privateSource)
  await writer.set(.reject)
  disk.root.probe.set {
    if case .beforeRemove(let path) = $0, path.contains("/pending/") { throw StoreFailure.io("interrupted") }
  }
  await #expect(throws: StoreFailure.io("interrupted")) { try await box.drain() }
  disk.root.probe.set(nil)
  let resumed = try await openBox(restarted(disk), writer, scope)
  #expect(try await resumed.drain() == 0)
  #expect(try await resumed.diagnostics().rejected == 1)
  #expect(try outboxRecords(disk).count == 1)
  #expect(await writer.sent.count == 1)
}

@Test("Confirmed erasure covers held, pending and rejected data without crossing scopes")
func outboxConfirmedErasure() async throws {
  for accountErase in [false, true] {
    let disk = try OpenedStore.make()
    defer { disk.close() }
    let old = try outboxScope()
    let fresh = try outboxScope(revision: "2")
    let other = try outboxScope("other")
    let separate = try outboxScope("third", account: "second")
    let writer = OutboxWriter()
    let control = try await openBox(disk, writer, separate)
    try await control.enqueue(localSkip, scope: separate, source: .catalogue)
    let box = try await openBox(disk, writer, old)
    _ = try await enqueuePair(box, old)
    let active = try await openBox(disk, writer, fresh, history: [old: superseded])
    try await active.enqueue(localSkip, scope: fresh, source: .catalogue)
    await writer.set(.reject)
    #expect(try await active.drain() == 0)
    try await active.enqueue(localSkip, scope: fresh, source: privateSource)
    let second = try await openBox(disk, writer, other)
    try await second.enqueue(localSkip, scope: other, source: .catalogue)
    let erase: OutboxErasure = accountErase
      ? .account(try requireAccount(old.account))
      : .profile(try requireProfile(old.profile))
    disk.root.probe.set {
      if case .beforeRemove(let path) = $0, path.contains("/rejected/") { throw StoreFailure.io("interrupted") }
    }
    await #expect(throws: StoreFailure.io("interrupted")) { try await Outbox.erase(erase, store: disk.store) }
    disk.root.probe.set(nil)
    try await Outbox.sweep(store: restarted(disk).store)
    let rows = try outboxRecords(disk)
    #expect(rows.count == (accountErase ? 1 : 2))
    #expect(rows.contains { $0.scope == separate })
    #expect(!rows.contains { $0.scope.profile == old.profile })
    #expect(try !disk.root.exists("outbox/transition.json"))
    #expect(try await second.drain() == (accountErase ? 0 : 1))
    let again = try await openBox(disk, writer, fresh)
    await #expect(throws: OutboxFailure.inactive) {
      try await again.enqueue(localSkip, scope: fresh, source: privateSource)
    }
  }
}

@Test("Erasing a contribution removes all target-derived bytes and late replies cannot recreate them")
func outboxRedaction() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let old = try outboxScope()
  let current = try outboxScope(revision: "4")
  let writer = OutboxWriter()
  let original = try await openBox(disk, writer, old)
  try await original.enqueue(localSkip, scope: old, source: privateSource, dedupeKey: "derived-key")
  await writer.set(.reject)
  #expect(try await original.drain() == 0)
  let shoot = try await enqueuePair(original, old)
  try await original.rate(.verified(reference: "revoked", scope: old, source: .catalogue), stars: 2)
  let independent = try await original.enqueue(localSkip, scope: old, source: .contributions(["safe"]))
  await writer.set(.pause)
  let post = Task { try await original.drain() }
  await writer.waitForPost()
  let invalidation = OutboxRevision.advanced(firstAt: epoch, contributions: ["revision-source"], references: ["revoked"])
  disk.root.probe.set { if $0 == .afterRename("outbox/transition.json") { throw StoreFailure.io("interrupted") } }
  await #expect(throws: StoreFailure.io("interrupted")) {
    try await openBox(disk, writer, current, history: [old: invalidation])
  }
  disk.root.probe.set(nil)
  let after = try await openBox(restarted(disk), writer, current)
  await writer.release()
  await #expect(throws: OutboxFailure.inactive) { try await post.value }
  #expect(try await after.list().isEmpty)
  #expect(try await after.drain() == 0)
  let rows = try outboxRecords(disk)
  #expect(rows.count == 5)
  #expect(rows.filter { $0.request != nil }.map(\.id) == [independent])
  #expect(rows.first { $0.id == shoot }?.retained == .shoot(epoch))
  #expect(rows.contains { $0.retained == .rating(2, nil) })
  #expect(rows.contains { $0.retained == .rating(4, true) })
  #expect(rows.contains { $0.retained == .skip(epoch) && $0.rejected })
  #expect(rows.allSatisfy { $0.hold == .until(epoch.addingTimeInterval(7 * 86400)) })
  for entry in rows where entry.id != independent {
    let path = try entry.address.path()
    let text = String(decoding: try disk.root.read(path), as: UTF8.self)
    for field in ["derived-key", "revision-source", "revoked", Data("target fields".utf8).base64EncodedString()] {
      #expect(!text.contains(field))
      #expect(!path.contains(field))
    }
  }
  #expect(try !disk.root.exists("outbox/transition.json"))
  _ = try await after.enqueue(localShot, scope: current, source: .catalogue)
  await #expect(throws: OutboxFailure.invalid) { try await after.rate(.queued(shoot), stars: 1) }
  #expect(try await after.drain() == 1)
}

@Test("A delayed reply cannot confirm a new submission that reused the old key")
func outboxLateReply() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let writer = OutboxWriter()
  let old = try await openBox(disk, writer, scope)
  try await old.enqueue(localSkip, scope: scope, source: .catalogue, dedupeKey: "same")
  await writer.set(.pause)
  let paused = Task { try await old.drain() }
  await writer.waitForPost()
  let other = try await Outbox.open(store: disk.store, activation: disk.store.activation(), transport: writer)
  #expect(try await other.drain() == 1)
  let fresh = try await other.enqueue(localSkip, scope: scope, source: .catalogue, dedupeKey: "same")
  await writer.release()
  #expect(try await paused.value == 0)
  #expect(try await other.list().map(\.id) == [fresh])
}

@Test("Interrupted no-space reclamation removes every dependent file on reopen")
func outboxReclaimStop() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let writer = OutboxWriter()
  let old = try outboxScope()
  let fresh = try outboxScope(revision: "2")
  let first = try await openBox(disk, writer, old)
  _ = try await enqueuePair(first, old)
  let current = try await openBox(disk, writer, fresh, history: [old: superseded])
  disk.root.probe.set {
    if case .bytes = $0 { throw StoreFailure.io("nospc") }
    if case .afterRename("outbox/.reclaim") = $0 { throw StoreFailure.io("stop") }
  }
  await #expect(throws: StoreFailure.io("stop")) {
    try await current.enqueue(localSkip, scope: fresh, source: .catalogue)
  }
  disk.root.probe.set(nil)
  try await Outbox.sweep(store: restarted(disk).store)
  #expect(try outboxRecords(disk).isEmpty)
  #expect(try !disk.root.exists("outbox/.reclaim"))
}
