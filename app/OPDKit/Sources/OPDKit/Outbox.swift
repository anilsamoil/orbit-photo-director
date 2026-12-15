import Foundation

/// One validated account. Opening the outbox never starts a network request.
public actor Outbox {
  private let store: PlanStore
  private let activation: Activation
  private let account: String
  private let transport: any OutboxTransport
  private let budget: OutboxBudget
  private var draining = false

  private init(
    store: PlanStore, activation: Activation, account: String,
    transport: any OutboxTransport, budget: OutboxBudget
  ) {
    self.store = store
    self.activation = activation
    self.account = account
    self.transport = transport
    self.budget = budget
  }

  /// Call after validating the session, including on revalidation of formerly granted profiles.
  public static func open(
    store: PlanStore, activation: Activation, transport: any OutboxTransport,
    restored: Bool = false, history: [OutboxScope: OutboxRevision] = [:]
  ) async throws -> Outbox {
    try await open(store: store, activation: activation, transport: transport,
                   restored: restored, history: history, budget: .standard)
  }

  static func open(
    store: PlanStore, activation: Activation, transport: any OutboxTransport,
    restored: Bool = false, history: [OutboxScope: OutboxRevision] = [:], budget: OutboxBudget
  ) async throws -> Outbox {
    guard let account = activation.accountID else { throw OutboxFailure.inactive }
    let box = Outbox(store: store, activation: activation, account: account.rawValue,
                     transport: transport, budget: budget)
    try await box.access { disk in
      try disk.revalidate(account: account.rawValue, restored: restored, history: history)
    }
    return box
  }

  /// Run on open and at retention cutoffs, including while signed out.
  public static func sweep(store: PlanStore) async throws {
    try await store.withOutbox(nil) { files, now, _ in
      _ = try OutboxStore(files: files, now: now, grants: [:], budget: .standard)
    }
  }

  public static func erase(_ confirmed: OutboxErasure, store: PlanStore) async throws {
    try await store.withOutbox(nil) { files, now, _ in
      _ = try OutboxStore(files: files, now: now, grants: [:], budget: .standard, erasing: confirmed)
    }
  }

  private func access<T: Sendable>(
    _ body: @Sendable (inout OutboxStore) throws -> T
  ) async throws -> T {
    try await store.withOutbox(activation) { [budget] files, now, grants in
      var disk = try OutboxStore(files: files, now: now, grants: grants, budget: budget)
      return try body(&disk)
    }
  }

  @discardableResult
  public func enqueue(
    _ action: OutboxAction, scope: OutboxScope, source: OutboxSource, dedupeKey: String? = nil
  ) async throws -> UUID {
    try await access { [account, activation] disk in
      guard disk.eligible(scope, for: account), scope.profile == activation.profileID?.rawValue
      else { throw OutboxFailure.inactive }
      guard source.valid, dedupeKey?.isEmpty != true else { throw OutboxFailure.invalid }
      let id = UUID()
      let key: OutboxKey
      switch action {
      case .shoot: key = .dedupe(id.uuidString)
      case .rating: throw OutboxFailure.invalid
      case .skip, .append: key = dedupeKey.map(OutboxKey.dedupe) ?? .append(id)
      }
      if let old = disk.entries.first(where: { $0.scope == scope && $0.request?.key == key }) {
        guard old.request?.action == action, old.request?.source == source else { throw OutboxFailure.invalid }
        return old.id
      }
      let request = OutboxRequest(id: id, scope: scope, key: key, action: action, source: source)
      try disk.insert(OutboxEntry(scope: scope, id: id, group: id, firstEnqueue: disk.now, request: request))
      return id
    }
  }

  /// An inline rating copies the exact Shoot's scope, lineage and first enqueue time.
  @discardableResult
  public func rate(
    _ origin: OutboxRatingOrigin, stars: Int, obstruction: Bool? = nil
  ) async throws -> UUID {
    guard (1...5).contains(stars) else { throw OutboxFailure.invalid }
    return try await access { [account, activation] disk in
      let id = UUID()
      let scope: OutboxScope
      let group: UUID
      let first: Date?
      let source: OutboxSource
      let reference: String?
      switch origin {
      case .queued(let shoot):
        guard let entry = disk.entries.first(where: { $0.id == shoot }),
          entry.dispatchable, let parent = entry.request, case .shoot = parent.action
        else { throw OutboxFailure.invalid }
        scope = entry.scope
        group = shoot
        first = entry.firstEnqueue
        source = parent.source
        reference = nil
      case .verified(let record, let binding, let lineage):
        guard !record.isEmpty, lineage.valid else { throw OutboxFailure.invalid }
        scope = binding
        group = id
        first = disk.now
        source = lineage
        reference = record
      }
      guard disk.eligible(scope, for: account), scope.profile == activation.profileID?.rawValue
      else { throw OutboxFailure.inactive }
      let request = OutboxRequest.rating(
        id: id, scope: scope, source: source, stars: stars, obstruction: obstruction, reference: reference
      )
      try disk.insert(OutboxEntry(scope: scope, id: id, group: group, firstEnqueue: first, request: request))
      return id
    }
  }

  public func list() async throws -> [OutboxRequest] {
    try await access { [account, activation] disk in
      disk.entries.filter {
        $0.scope.profile == activation.profileID?.rawValue && disk.eligible($0.scope, for: account)
          && !$0.held && !$0.rejected
      }.compactMap(\.request)
    }
  }

  public func diagnostics() async throws -> OutboxDiagnostics {
    try await access { [account] disk in
      let mine = disk.entries.filter { $0.scope.account == account }
      let visible = mine.filter { disk.eligible($0.scope, for: account) && !$0.held }
      return OutboxDiagnostics(
        pending: visible.filter { !$0.rejected }.count,
        rejected: visible.filter(\.rejected).count,
        held: mine.count - visible.count
      )
    }
  }

  public func drain() async throws -> Int {
    guard !draining else { return 0 }
    draining = true
    defer { draining = false }
    var committed = 0
    while !Task.isCancelled {
      let next = try await access { [account] disk in
        disk.entries.first { disk.eligible($0.scope, for: account) && $0.dispatchable }?.request
      }
      guard let request = next, !Task.isCancelled else { break }
      let reply: OutboxReply
      do { reply = try await transport.send(request) }
      catch { break }
      let result = try await access { [account] disk -> Int? in
        guard !Task.isCancelled, disk.eligible(request.scope, for: account),
          let index = disk.entries.firstIndex(where: { $0.dispatchable && $0.request == request })
        else { return nil }
        var next = disk.entries
        switch reply {
        case .committed(request.id, request.scope, let reference):
          if case .shoot = request.action {
            guard let reference, !reference.isEmpty else { return nil }
            for i in next.indices where next[i].group == request.id && next[i].scope == request.scope {
              next[i].attach(reference)
            }
          }
          next.remove(at: index)
          try disk.replace(next)
          return 1
        case .rejected(request.id, request.scope):
          next[index].rejected = true
          try disk.replace(next)
          return 0
        default: return nil
        }
      }
      guard let result else { break }
      committed += result
    }
    return committed
  }
}
