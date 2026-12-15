import Foundation

/// Access only inside PlanStore.withOutbox. A transition records new bytes and opaque
/// removals, so interrupted cleanup can finish without retaining a copy of erased fields.
struct OutboxStore {
  private struct Change: Codable {
    let writes: [OutboxEntry]
    let removals: [OutboxAddress]
  }

  let files: DirectoryFileRoot
  let now: Date
  let grants: [String: String]
  let budget: OutboxBudget
  var entries: [OutboxEntry] = []
  private let reclaimPath = "outbox/.reclaim"
  private let journal = "outbox/transition.json"
  private let erasedPath = "outbox/.erased"
  private var erased = Set<String>()

  init(
    files: DirectoryFileRoot, now: Date, grants: [String: String], budget: OutboxBudget,
    erasing confirmed: OutboxErasure? = nil
  ) throws {
    self.budget = budget
    self.files = files
    self.now = now
    self.grants = grants
    guard files.protectedStorageAvailable() else { throw OutboxFailure.unavailable }
    if try files.exists(erasedPath) {
      erased = try JSONDecoder().decode(Set<String>.self, from: files.read(erasedPath))
    }
    if let confirmed {
      switch confirmed {
      case .account(let owner):
        erased.insert(AccountLayout.pathToken("account:" + AccountLayout.encode(owner.rawValue)))
      case .profile(let profile):
        erased.insert(AccountLayout.pathToken("profile:" + profile.rawValue))
      }
      try files.write(JSONEncoder().encode(erased), to: erasedPath)
    }
    if try files.exists(journal) {
      try replay(JSONDecoder().decode(Change.self, from: files.read(journal)))
    }
    let readable = try scan()
    // Account deletion uses the directory binding alone. A damaged unrelated
    // file cannot prevent it or be treated as evidence for any other operation.
    if case .account = confirmed { return }
    guard readable, Set(entries.map(\.id)).count == entries.count else { throw StoreFailure.corrupt }
    entries.sort { ($0.firstEnqueue ?? .distantPast, $0.id.uuidString) < ($1.firstEnqueue ?? .distantPast, $1.id.uuidString) }
    try prune(entries)
  }

  private mutating func scan() throws -> Bool {
    entries.removeAll()
    var unreadable = false
    for owner in try files.children("outbox") {
      let parent = "outbox/\(owner)"
      if parent == journal { continue }
      if AccountLayout.isHiddenTemp(owner) {
        try remove(parent)
        continue
      }
      for folder in ["pending", "rejected"] {
        let directory = "\(parent)/\(folder)"
        for filename in try files.children(directory) {
          let path = "\(directory)/\(filename)"
          if AccountLayout.isHiddenTemp(filename) || erased.contains(AccountLayout.pathToken("account:" + owner)) {
            try remove(path)
            continue
          }
          guard let entry = try? JSONDecoder().decode(OutboxEntry.self, from: files.read(path)),
            (try? entry.address.path()) == path, canonicalRevisionString(entry.scope.revision) != nil,
            ProfileID(entry.scope.profile) != nil,
            entry.request.map({ $0.id == entry.id && $0.scope == entry.scope }) ?? (entry.retained != nil)
          else {
            unreadable = true
            continue
          }
          if deleted(entry.scope) {
            try remove(path)
          } else {
            entries.append(entry)
          }
        }
      }
    }
    if try files.exists(reclaimPath) {
      let first = try JSONDecoder().decode(OutboxEntry.self, from: files.read(reclaimPath))
      try finishReclaim(first)
    }
    return !unreadable
  }

  private mutating func replay(_ change: Change) throws {
    while true {
      do {
        try apply(change, replaying: true)
        return
      } catch StoreFailure.io("nospc") {
        // The pending journal owns its groups until settlement. Reclaiming
        // another group uses only a rename, even if an earlier retry stopped.
        let resuming = try files.exists(reclaimPath)
        guard try scan() else { throw StoreFailure.corrupt }
        if resuming { continue }
        let removals = Set(change.removals.map(\.id))
        var reserved = Set(change.writes.map(\.group))
        for row in entries where removals.contains(row.id) { reserved.insert(row.group) }
        let groups = orderedHeld(entries.filter { !reserved.contains($0.group) })
        let expired = groups.first { $0.contains { $0.expired(at: now) } }
        guard let group = expired ?? groups.first else { throw StoreFailure.io("nospc") }
        try reclaim(group[0])
      }
    }
  }

  func eligible(_ scope: OutboxScope, for account: String) -> Bool {
    scope.account == account && grants[scope.profile] == scope.revision && !deleted(scope)
  }

  private func deleted(_ scope: OutboxScope) -> Bool {
    erased.contains(AccountLayout.pathToken("account:" + AccountLayout.encode(scope.account)))
      || erased.contains(AccountLayout.pathToken("profile:" + scope.profile))
  }

  mutating func replace(_ next: [OutboxEntry]) throws {
    let addresses = Set(next.map(\.address))
    let old = Dictionary(uniqueKeysWithValues: entries.map { ($0.address, $0) })
    let writes = next.filter { old[$0.address] != $0 }
    let removals = entries.map(\.address).filter { !addresses.contains($0) }
    guard !writes.isEmpty || !removals.isEmpty else { return }
    let change = Change(writes: writes, removals: removals)
    if writes.count + removals.count > 1 {
      try files.write(JSONEncoder().encode(change), to: journal)
    }
    try apply(change)
    entries = next
  }

  /// At ENOSPC even a small new journal may fail. Rename a held member as
  /// the durable intent. Its group remains inaccessible until removal finishes.
  mutating func reclaim(_ first: OutboxEntry) throws {
    guard first.held else { throw StoreFailure.corrupt }
    try files.rename(first.address.path(), to: reclaimPath)
    try finishReclaim(first)
  }

  private mutating func finishReclaim(_ first: OutboxEntry) throws {
    let group = entries.filter { $0.group == first.group && $0.scope == first.scope }
    for row in group where row.id != first.id {
      try remove(row.address.path())
    }
    try remove(reclaimPath)
    entries.removeAll { $0.group == first.group && $0.scope == first.scope }
  }

  private func apply(_ change: Change, replaying: Bool = false) throws {
    for entry in change.writes where !deleted(entry.scope) {
      let path = try entry.address.path()
      if replaying, let bytes = try? files.read(path),
        (try? JSONDecoder().decode(OutboxEntry.self, from: bytes)) == entry {
        try files.syncParent(of: path)
      } else {
        try files.write(JSONEncoder().encode(entry), to: path)
      }
    }
    for address in change.removals { try remove(address.path()) }
    if try files.exists(journal) { try remove(journal) }
  }

  private func remove(_ path: String) throws {
    if try files.exists(path) {
      guard try files.isRegularFile(path) else { throw StoreFailure.corrupt }
      try files.probe.emit(.beforeRemove(path))
      try files.unlinkRegularFile(path)
      guard try !files.exists(path) else { throw StoreFailure.io("unlink") }
    }
    try files.syncParent(of: path)
  }
}
