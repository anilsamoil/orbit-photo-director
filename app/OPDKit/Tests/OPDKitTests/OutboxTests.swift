import Foundation
import Synchronization
@testable import OPDKit
import Testing

private actor Writer: OutboxTransport {
  var attempts: [OutboxRequest] = []
  var reservations: [OutboxKey: Date] = [:]
  var loseFirst = true
  let clock: ManualClock

  init(_ clock: ManualClock) { self.clock = clock }

  func send(_ request: OutboxRequest) async throws -> OutboxReply {
    attempts.append(request)
    if reservations[request.key] == nil { reservations[request.key] = clock.now() }
    if loseFirst {
      loseFirst = false
      throw URLError(.networkConnectionLost)
    }
    return .committed(request.id, request.scope)
  }
}

@Test("A lost monthly append acknowledgment survives restart without duplicating the log")
func outboxAppendRestart() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let account = try requireAccount("sample")
  let profile = try requireProfile("primary")
  let scope = OutboxScope(account: account, profile: profile, revision: "1")
  let writer = Writer(disk.clock)
  let activation = try await disk.store.setActiveSession(account: account, profile: profile, revision: "1")
  let first = try await Outbox.open(store: disk.store, activation: activation, transport: writer)
  let action = OutboxAction.append(Data("sample".utf8))
  let id = try await first.enqueue(action, scope: scope, source: .catalogue)
  let retained = try await first.drain()
  #expect(retained == 0)
  let before = try await first.diagnostics()
  #expect(before.pending == 1)

  disk.clock.advance(by: 32 * 86400)
  let store = PlanStore(root: DirectoryFileRoot(root: disk.url), clock: disk.clock)
  let next = try await store.setActiveSession(account: account, profile: profile, revision: "1")
  let reopened = try await Outbox.open(store: store, activation: next, transport: writer)
  let recovered = try await reopened.drain()
  #expect(recovered == 1)
  let attempts = await writer.attempts
  #expect(attempts.count == 2)
  let sent = try #require(attempts.first)
  #expect(sent.id == id)
  #expect(sent.key == .append(id))
  #expect(sent.scope == scope)
  #expect(sent.action == action)
  #expect(attempts.first == attempts.last)
  let dates = await writer.reservations
  #expect(dates.count == 1)
  #expect(dates[sent.key] == epoch)
  let second = try await reopened.enqueue(action, scope: scope, source: .catalogue)
  #expect(second != id)
  let count = try await reopened.drain()
  #expect(count == 1)
  let total = await writer.reservations.count
  #expect(total == 2)
  let after = try await reopened.diagnostics()
  #expect(after.pending == 0)
}

@Test("A mismatched or ambiguous response cannot retire an action")
func outboxChecksAcknowledgment() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let writer = OutboxWriter()
  let box = try await openBox(disk, writer, scope)
  try await box.enqueue(localSkip, scope: scope, source: privateSource, dedupeKey: "stable")
  await writer.set(.wrongAction, .wrongScope, .retry)
  for _ in 0..<3 {
    #expect(try await box.drain() == 0)
    #expect(try await box.list().count == 1)
  }
  #expect(try await box.drain() == 1)
  #expect(try outboxRecords(disk).isEmpty)
}

@Test("The file and its parent are synced with protection before enqueue returns")
func outboxDurableWrite() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let writer = OutboxWriter()
  let box = try await openBox(disk, writer, scope)
  let events = Mutex<[DiskEvent]>([])
  disk.root.probe.set { event in events.withLock { $0.append(event) } }
  let id = try await box.enqueue(localSkip, scope: scope, source: privateSource, dedupeKey: "sensitive")
  disk.root.probe.set(nil)
  let entry = try #require(outboxRecords(disk).first)
  let path = try entry.address.path()
  #expect(entry.id == id)
  #expect(!path.contains("sensitive"))
  let expected: [DiskEvent] = [.protect(path), .syncedFile(path), .beforeRename(path),
                               .beforeDirectorySync(path), .syncedDirectory(path), .afterRename(path)]
  let observed = events.withLock { $0.filter { expected.contains($0) } }
  #expect(observed == expected)
  disk.gate.set(false)
  await #expect(throws: OutboxFailure.unavailable) { try await box.drain() }
  await #expect(throws: OutboxFailure.unavailable) { try await Outbox.sweep(store: disk.store) }
  #expect(await writer.sent.isEmpty)
  disk.gate.set(true)
  #expect(try await box.drain() == 1)
}

@Test("Same keys stay distinct across revisions, profiles and switched accounts")
func outboxScopedKeys() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let a = try outboxScope()
  let b = try outboxScope("other")
  let c = try outboxScope(account: "second")
  let writer = OutboxWriter()
  let first = try await openBox(disk, writer, a)
  try await first.enqueue(localSkip, scope: a, source: privateSource, dedupeKey: "same")
  let second = try await openBox(disk, writer, b, grants: [a, b])
  try await second.enqueue(localSkip, scope: b, source: privateSource, dedupeKey: "same")
  await #expect(throws: OutboxFailure.inactive) {
    try await second.enqueue(localSkip, scope: a, source: privateSource)
  }
  #expect(try await second.list().count == 1)
  let other = try await openBox(disk, writer, c)
  try await other.enqueue(localSkip, scope: c, source: privateSource, dedupeKey: "same")
  #expect(try outboxRecords(disk).count == 3)
  await #expect(throws: OutboxFailure.inactive) { try await second.drain() }
  #expect(try await other.drain() == 1)
  #expect(try outboxRecords(disk).count == 2)
  let resumed = try await openBox(restarted(disk), writer, a, grants: [a, b])
  #expect(try await resumed.drain() == 2)
  let posted = await writer.sent.map(\.scope)
  #expect(posted.first == c)
  #expect(Set(posted) == [a, b, c])
  #expect(try outboxRecords(disk).isEmpty)
}

@Test("Grant loss is recoverable and does not let a late acknowledgment remove an entry")
func outboxGrantLoss() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let a = try outboxScope()
  let b = try outboxScope("other")
  let writer = OutboxWriter()
  let box = try await openBox(disk, writer, a)
  try await box.enqueue(localSkip, scope: a, source: privateSource)
  await writer.set(.pause)
  let post = Task { try await box.drain() }
  await writer.waitForPost()
  let switched = try await openBox(disk, writer, b, grants: [b])
  await writer.release()
  await #expect(throws: OutboxFailure.inactive) { try await post.value }
  disk.clock.advance(by: 10 * 86400)
  try await Outbox.sweep(store: disk.store)
  #expect(try await switched.drain() == 0)
  #expect(try outboxRecords(disk).count == 1)
  let stale = try await openBox(disk, writer, b, grants: [a, b])
  #expect(try await stale.drain() == 0)
  let recovery = try restoredCopy(disk)
  defer { recovery.close() }
  let restored = try await openBox(recovery, writer, b, grants: [a, b], restored: true)
  #expect(try await restored.drain() == 1)
  #expect(await writer.records[a]?.count == 1)
}

@Test("A cancelled send cannot retire a durable action")
func outboxCancelled() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let writer = OutboxWriter()
  let box = try await openBox(disk, writer, scope)
  try await box.enqueue(localSkip, scope: scope, source: privateSource)
  await writer.set(.pause)
  let posting = Task { try await box.drain() }
  await writer.waitForPost()
  #expect(try await box.drain() == 0)
  posting.cancel()
  await writer.release()
  #expect(try await posting.value == 0)
  #expect(try await box.list().count == 1)
  #expect(try await box.drain() == 1)
  #expect(await writer.records[scope]?.count == 1)
}

@Test("Shoot acknowledgment must supply the exact reference before rating dispatch")
func outboxRatingRestart() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let writer = OutboxWriter()
  let box = try await openBox(disk, writer, scope)
  let shot = try await enqueuePair(box, scope)
  await writer.set(.missing, .lost, .valid, .retry)
  #expect(try await box.drain() == 0)
  #expect(try await box.drain() == 0)
  #expect(try outboxRecords(disk).count == 2)
  let retry = try await openBox(restarted(disk), writer, scope)
  #expect(try await retry.drain() == 1)
  let record = try #require(outboxRecords(disk).first)
  let rating = try #require(record.request)
  #expect(rating.action == .rating(stars: 4, obstruction: true, reference: "verified-" + shot.uuidString))
  #expect(rating.source == privateSource)
  #expect(record.group == shot)
  #expect(record.firstEnqueue == epoch)
  let final = try await openBox(restarted(disk), writer, scope)
  #expect(try await final.drain() == 1)
  let sent = await writer.sent
  #expect(sent.map(\.id) == [shot, shot, shot, rating.id, rating.id])
  #expect(sent.last == rating)
  #expect(await writer.records[scope]?.count == 2)
}

@Test("A terminal rejection moves into rejected storage and dependent stars stay pending")
func outboxRejection() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let writer = OutboxWriter()
  let box = try await openBox(disk, writer, scope)
  let shot = try await enqueuePair(box, scope)
  await writer.set(.reject)
  #expect(try await box.drain() == 0)
  let restarted = try await openBox(restarted(disk), writer, scope)
  #expect(try await restarted.drain() == 0)
  let counts = try await restarted.diagnostics()
  #expect(counts.rejected == 1)
  #expect(counts.pending == 1)
  let rejected = try #require(outboxRecords(disk).first { $0.id == shot })
  #expect(try rejected.address.path().contains("/rejected/"))
  #expect(rejected.request?.source == privateSource)
  #expect(await writer.sent.count == 1)
}

@Test("Unresolved, empty or bypassed rating provenance is refused")
func outboxSourceAdmission() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let box = try await openBox(disk, OutboxWriter(), scope)
  for source in [OutboxSource.unresolved, .contributions([]), .contributions([""])] {
    await #expect(throws: OutboxFailure.invalid) {
      try await box.enqueue(localShot, scope: scope, source: source)
    }
  }
  await #expect(throws: OutboxFailure.invalid) {
    try await box.enqueue(.rating(stars: 2, obstruction: nil, reference: "unverified"), scope: scope, source: .catalogue)
  }
  #expect(try await box.list().isEmpty)
}

@Test("Dedupe keys preserve the original code units, even when Swift considers two strings equal")
func outboxDedupeEncoding() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let box = try await openBox(disk, OutboxWriter(), scope)
  let original = try await box.enqueue(localSkip, scope: scope, source: .catalogue, dedupeKey: "é")
  let duplicate = try await box.enqueue(localSkip, scope: scope, source: .catalogue, dedupeKey: "é")
  let distinct = try await box.enqueue(localSkip, scope: scope, source: .catalogue, dedupeKey: "e\u{301}")
  #expect(original == duplicate)
  #expect(original != distinct)
  #expect(try await box.list().count == 2)
}

@Test("Two shoots of the same pass get distinct scoped references and rating keys")
func outboxTwoShoots() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let writer = OutboxWriter()
  let box = try await openBox(disk, writer, scope)
  let a = try await enqueuePair(box, scope)
  let b = try await enqueuePair(box, scope)
  #expect(a != b)
  #expect(try await box.drain() == 4)
  let requests = await writer.sent
  #expect(Set(requests.map(\.key)).count == 4)
  for id in [a, b] {
    let verified = "verified-" + id.uuidString
    #expect(requests.contains { $0.action == .rating(stars: 4, obstruction: true, reference: verified) })
  }
}

@Test("Switching back to the original selection never authorizes an older callback")
func outboxRenewedSession() async throws {
  let disk = try OpenedStore.make()
  defer { disk.close() }
  let scope = try outboxScope()
  let writer = OutboxWriter()
  let old = try await openBox(disk, writer, scope)
  try await old.enqueue(localSkip, scope: scope, source: .catalogue)
  let renewed = try await openBox(disk, writer, scope)
  await #expect(throws: OutboxFailure.inactive) { try await old.drain() }
  #expect(await writer.sent.isEmpty)
  #expect(try await renewed.drain() == 1)
}
