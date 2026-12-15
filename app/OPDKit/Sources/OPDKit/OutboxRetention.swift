import Foundation

/// Only the original account's validated session may supply these results.
/// An expiry-only lookup does not authorize reading a profile or draining it.
public enum OutboxRevision: Sendable {
  case noAdvance
  case expiry(Date)
  case advanced(firstAt: Date, contributions: Set<String>, references: Set<String>)
}

public enum OutboxErasure: Sendable {
  case account(AccountID)
  case profile(ProfileID)
}

struct OutboxBudget: Sendable {
  let count: Int
  let bytes: Int
  static let standard = OutboxBudget(count: 200, bytes: 4 * 1024 * 1024)
}

extension OutboxEntry {
  func expired(at now: Date) -> Bool {
    switch hold {
    case .ordinary, .noAdvance: return false
    case .until(let deadline): return deadline <= now
    case .quarantine:
      guard let firstEnqueue, firstEnqueue.timeIntervalSince1970.isFinite,
        firstEnqueue.timeIntervalSince1970 >= 0, firstEnqueue <= now
      else { return true }
      return firstEnqueue.addingTimeInterval(24 * 3600) <= now
    }
  }

  mutating func limit(to deadline: Date) {
    if case .until(let old) = hold, old <= deadline { return }
    hold = .until(deadline)
  }

  func affected(contributions: Set<String>, references: Set<String>) -> Bool {
    guard let request else { return false }
    if case .rating(_, _, let reference?) = request.action, references.contains(reference) {
      return true
    }
    switch request.source {
    case .catalogue: return false
    case .contributions(let ids): return !ids.isDisjoint(with: contributions)
    case .unresolved: return !contributions.isEmpty
    }
  }

  mutating func redact() {
    guard let action = request?.action else { return }
    switch action {
    case .shoot(let when, _): retained = .shoot(when)
    case .skip(let when, _): retained = .skip(when)
    case .rating(let stars, let obstruction, _): retained = .rating(stars, obstruction)
    case .append: retained = nil
    }
    request = nil
  }
}

extension OutboxStore {
  mutating func revalidate(
    account: String, restored: Bool, history: [OutboxScope: OutboxRevision]
  ) throws {
    var next = entries
    var redact = Set<UUID>()
    for i in next.indices where next[i].scope.account == account {
      let scope = next[i].scope
      let omitted = grants[scope.profile] == nil
      switch history[scope] {
      case .advanced(let first, let contributions, let references):
        guard first <= now, grants[scope.profile] != scope.revision else { throw OutboxFailure.invalid }
        next[i].verifiedThrough = grants[scope.profile]
        next[i].limit(to: first.addingTimeInterval(7 * 86400))
        if next[i].affected(contributions: contributions, references: references) {
          redact.insert(next[i].group)
        }
      case .expiry(let deadline):
        guard omitted else { throw OutboxFailure.invalid }
        next[i].limit(to: deadline)
      case .noAdvance:
        guard omitted else { throw OutboxFailure.invalid }
        if case .until = next[i].hold { continue }
        next[i].hold = .noAdvance
      case nil:
        if eligible(scope, for: account) {
          if case .until = next[i].hold { continue }
          next[i].hold = .ordinary
        } else if let current = grants[scope.profile], next[i].verifiedThrough != current {
          // An expiry-only result never proves that missed invalidations were applied.
          throw OutboxFailure.invalid
        } else if omitted && restored && next[i].hold == .ordinary {
          next[i].hold = .quarantine
        }
      }
    }
    for i in next.indices where redact.contains(next[i].group) {
      next[i].redact()
    }
    try prune(next.filter { $0.request != nil || $0.retained != nil })
  }

  /// Include every retained account, even when the app starts signed out.
  mutating func prune(_ records: [OutboxEntry]) throws {
    let expired = Set(records.filter { $0.expired(at: now) }.map(\.group))
    let remaining = records.filter { !expired.contains($0.group) }
    let groups = orderedHeld(remaining)
    var count = 0
    var bytes = 0
    var sizes: [UUID: Int] = [:]
    for group in groups {
      let size = try group.reduce(0) { try $0 + JSONEncoder().encode($1).count }
      count += group.count
      bytes += size
      sizes[group[0].group] = size
    }
    var evicted = Set<UUID>()
    for group in groups where count > budget.count || bytes > budget.bytes {
      let id = group[0].group
      evicted.insert(id)
      count -= group.count
      bytes -= sizes[id] ?? 0
    }
    var removed = expired.union(evicted)
    for row in records where removed.remove(row.group) != nil {
      try reclaim(row)
    }
    try replace(remaining.filter { !evicted.contains($0.group) })
  }

  func orderedHeld(_ records: [OutboxEntry]) -> [[OutboxEntry]] {
    Dictionary(grouping: records.filter(\.held), by: \.group).values.sorted {
      ($0[0].firstEnqueue ?? .distantPast, $0[0].group.uuidString)
        < ($1[0].firstEnqueue ?? .distantPast, $1[0].group.uuidString)
    }
  }

  mutating func insert(_ entry: OutboxEntry) throws {
    while true {
      do {
        try replace(entries + [entry])
        return
      } catch StoreFailure.io("nospc") {
        // A failed sync may follow a successful rename. Never evict to retry that write.
        let path = try entry.address.path()
        if try files.exists(path) {
          guard try JSONDecoder().decode(OutboxEntry.self, from: files.read(path)) == entry
          else { throw OutboxFailure.unsaved }
          try files.syncParent(of: path)
          return
        }
        guard let oldest = orderedHeld(entries).first else { throw OutboxFailure.unsaved }
        try reclaim(oldest[0])
      }
    }
  }
}
