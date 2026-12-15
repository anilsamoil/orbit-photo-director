import Foundation
@testable import OPDKit
import Testing

actor OutboxWriter: OutboxTransport {
  enum Response { case valid, retry, reject, lost, pause, missing, wrongAction, wrongScope }
  var sent: [OutboxRequest] = []
  var responses: [Response] = []
  var pending: CheckedContinuation<Void, Never>?
  var records: [OutboxScope: Set<OutboxKey>] = [:]

  func set(_ steps: Response...) { responses = steps }
  func waitForPost() async {
    while pending == nil { await Task.yield() }
  }
  func release() { pending?.resume(); pending = nil }

  func send(_ request: OutboxRequest) async throws -> OutboxReply {
    sent.append(request)
    let response = responses.isEmpty ? .valid : responses.removeFirst()
    switch response {
    case .retry: return .retry
    case .reject: return .rejected(request.id, request.scope)
    case .missing: return .committed(request.id, request.scope)
    case .wrongAction: return .committed(UUID(), request.scope)
    case .wrongScope: return .committed(request.id, try outboxScope("other"))
    case .pause: await withCheckedContinuation { pending = $0 }
    case .lost, .valid: break
    }
    records[request.scope, default: []].insert(request.key)
    if response == .lost { throw URLError(.networkConnectionLost) }
    return .committed(request.id, request.scope, reference: "verified-" + request.id.uuidString)
  }
}

func outboxScope(
  _ profile: String = "primary", account: String = "example", revision: String = "1"
) throws -> OutboxScope {
  OutboxScope(account: try requireAccount(account), profile: try requireProfile(profile), revision: revision)
}

func openBox(
  _ disk: OpenedStore, _ writer: OutboxWriter, _ scope: OutboxScope,
  grants: [OutboxScope]? = nil, restored: Bool = false,
  history: [OutboxScope: OutboxRevision] = [:], budget: OutboxBudget = .standard
) async throws -> Outbox {
  let store = disk.store
  let active = try await store.setActiveSession(account: requireAccount(scope.account),
                                                profile: requireProfile(scope.profile), revision: scope.revision)
  if let grants {
    var revisions: [ProfileID: String] = [:]
    for grant in grants { revisions[try requireProfile(grant.profile)] = grant.revision }
    try await store.setOwnProfiles(revisions, activation: active.token)
  }
  return try await Outbox.open(store: store, activation: store.activation(), transport: writer,
                               restored: restored, history: history, budget: budget)
}

func restarted(_ disk: OpenedStore) -> OpenedStore {
  let root = DirectoryFileRoot(root: disk.url, availability: disk.gate)
  return OpenedStore(url: disk.url, root: root, clock: disk.clock,
                     store: PlanStore(root: root, clock: disk.clock), gate: disk.gate)
}

func outboxRecords(_ disk: OpenedStore) throws -> [OutboxEntry] {
  var result: [OutboxEntry] = []
  for owner in try disk.root.children("outbox") where !owner.contains(".") {
    for folder in ["pending", "rejected"] {
      let path = "outbox/\(owner)/\(folder)"
      for filename in try disk.root.children(path) {
        let bytes = try disk.root.read("\(path)/\(filename)")
        result.append(try JSONDecoder().decode(OutboxEntry.self, from: bytes))
      }
    }
  }
  return result
}

let localShot = OutboxAction.shoot(at: epoch, target: Data("target fields".utf8))
let localSkip = OutboxAction.skip(at: epoch, target: Data("target fields".utf8))
let privateSource = OutboxSource.contributions(["revision-source"])
let superseded = OutboxRevision.advanced(firstAt: epoch, contributions: [], references: [])

func enqueuePair(_ box: Outbox, _ scope: OutboxScope) async throws -> UUID {
  let shot = try await box.enqueue(localShot, scope: scope, source: privateSource)
  try await box.rate(.queued(shot), stars: 4, obstruction: true)
  return shot
}

func restoredCopy(_ disk: OpenedStore, after elapsed: TimeInterval = 0) throws -> OpenedStore {
  let restore = try OpenedStore.make()
  try FileManager.default.createDirectory(at: restore.url, withIntermediateDirectories: true)
  try FileManager.default.copyItem(at: disk.url.appendingPathComponent("outbox"),
                                   to: restore.url.appendingPathComponent("outbox"))
  restore.clock.advance(by: disk.clock.now().timeIntervalSince(epoch) + elapsed)
  return restore
}
