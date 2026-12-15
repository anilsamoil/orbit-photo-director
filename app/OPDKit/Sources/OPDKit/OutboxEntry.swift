import Foundation

/// The server-issued generations and revision of the original input, independent of device activation.
public struct OutboxScope: Codable, Hashable, Sendable {
  public let account: String
  public let profile: String
  public let revision: String

  public init(account: AccountID, profile: ProfileID, revision: String) {
    self.account = account.rawValue
    self.profile = profile.rawValue
    self.revision = revision
  }
}

public enum OutboxSource: Codable, Equatable, Sendable {
  case catalogue
  case contributions(Set<String>)
  case unresolved
}

public enum OutboxAction: Codable, Equatable, Sendable {
  case append(Data)
  case shoot(at: Date, target: Data)
  case skip(at: Date, target: Data)
  case rating(stars: Int, obstruction: Bool?, reference: String?)
}

public enum OutboxKey: Codable, Hashable, Sendable {
  case dedupe(String)
  case append(UUID)

  // The service reserves the exact original code units. Swift String equality normalizes them.
  public static func == (lhs: OutboxKey, rhs: OutboxKey) -> Bool {
    switch (lhs, rhs) {
    case let (.dedupe(a), .dedupe(b)): return a.utf16.elementsEqual(b.utf16)
    case let (.append(a), .append(b)): return a == b
    default: return false
    }
  }

  public func hash(into hasher: inout Hasher) {
    switch self {
    case .dedupe(let raw): hasher.combine(Data(raw.utf8))
    case .append(let id): hasher.combine(id)
    }
  }
}

public struct OutboxRequest: Codable, Equatable, Sendable {
  public let id: UUID
  public let scope: OutboxScope
  public let key: OutboxKey
  public let action: OutboxAction
  public let source: OutboxSource
}

/// Only a verified receipt for the original write is a commitment.
/// An unreadable success, a closed settlement route, 401 or 5xx is retryable.
public enum OutboxReply: Sendable {
  case committed(UUID, OutboxScope, reference: String? = nil)
  case rejected(UUID, OutboxScope)
  case retry
}

public protocol OutboxTransport: Sendable {
  func send(_ request: OutboxRequest) async throws -> OutboxReply
}

public enum OutboxFailure: Error, Equatable {
  case inactive, invalid, unsaved, unavailable
}

public struct OutboxDiagnostics: Equatable, Sendable {
  public let pending: Int
  public let rejected: Int
  public let held: Int
}

enum OutboxHold: Codable, Equatable {
  case ordinary
  case noAdvance
  case quarantine
  case until(Date)
}

enum IndependentAction: Codable, Equatable {
  case shoot(Date)
  case skip(Date)
  case rating(Int, Bool?)
}

struct OutboxAddress: Codable, Hashable {
  var account: String
  var id: UUID
  var rejected: Bool

  func path() throws -> String {
    guard let owner = AccountID(account) else { throw StoreFailure.corrupt }
    let folder = rejected ? "rejected" : "pending"
    return "\(AccountLayout.outboxDirectory(account: owner))/\(folder)/\(id.uuidString).json"
  }
}

struct OutboxEntry: Codable, Equatable {
  let scope: OutboxScope
  let id: UUID
  let group: UUID
  let firstEnqueue: Date?
  var request: OutboxRequest?
  var retained: IndependentAction?
  var rejected = false
  var hold = OutboxHold.ordinary
  var verifiedThrough: String?

  var address: OutboxAddress {
    OutboxAddress(account: scope.account, id: id, rejected: rejected)
  }

  var held: Bool {
    switch hold {
    case .until, .quarantine: return true
    case .ordinary, .noAdvance: return false
    }
  }

  var dispatchable: Bool {
    guard !held, !rejected, let request, request.source.valid else { return false }
    if case .rating(_, _, nil) = request.action { return false }
    return true
  }
}

public enum OutboxRatingOrigin: Sendable {
  case queued(UUID)
  case verified(reference: String, scope: OutboxScope, source: OutboxSource)
}

extension OutboxSource {
  var valid: Bool {
    switch self {
    case .catalogue: return true
    case .contributions(let ids): return !ids.isEmpty && !ids.contains("")
    case .unresolved: return false
    }
  }
}

extension OutboxRequest {
  static func rating(
    id: UUID, scope: OutboxScope, source: OutboxSource,
    stars: Int, obstruction: Bool?, reference: String?
  ) -> OutboxRequest {
    let key = reference.map { "rate:\($0):\(id.uuidString)" } ?? id.uuidString
    return OutboxRequest(
      id: id, scope: scope, key: .dedupe(key),
      action: .rating(stars: stars, obstruction: obstruction, reference: reference), source: source
    )
  }
}

extension OutboxEntry {
  mutating func attach(_ reference: String) {
    guard let original = request, case .rating(let stars, let obstruction, nil) = original.action else { return }
    request = .rating(id: id, scope: scope, source: original.source, stars: stars,
                      obstruction: obstruction, reference: reference)
  }
}

extension OutboxEntry {
  init(from decoder: any Decoder) throws {
    let row = try decoder.container(keyedBy: CodingKeys.self)
    scope = try row.decode(OutboxScope.self, forKey: .scope)
    id = try row.decode(UUID.self, forKey: .id)
    group = try row.decode(UUID.self, forKey: .group)
    // A malformed first enqueue time makes a restored quarantine ineligible
    // for retention. It must not prevent cleanup of other groups.
    firstEnqueue = try? row.decode(Date.self, forKey: .firstEnqueue)
    request = try row.decodeIfPresent(OutboxRequest.self, forKey: .request)
    retained = try row.decodeIfPresent(IndependentAction.self, forKey: .retained)
    rejected = try row.decode(Bool.self, forKey: .rejected)
    hold = try row.decode(OutboxHold.self, forKey: .hold)
    verifiedThrough = try row.decodeIfPresent(String.self, forKey: .verifiedThrough)
  }
}
