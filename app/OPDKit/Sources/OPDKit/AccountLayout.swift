import Foundation

/// Paths under the injected file root. Account and profile ids are hex-encoded so case variants cannot alias.
public enum AccountLayout {
  /// Directory reserved for W-31. It sits outside the account plan folder, so sign-out never trashes it.
  public static func outboxDirectory(account: AccountID) -> String {
    "outbox/\(encode(account.rawValue))"
  }

  static func encode(_ raw: String) -> String {
    raw.utf8.map { String(format: "%02x", $0) }.joined()
  }

  static func accountDirectory(_ account: AccountID) -> String {
    "accounts/\(encode(account.rawValue))"
  }

  static func planFile(_ account: AccountID) -> String {
    "\(accountDirectory(account))/plan.bin"
  }

  static func authorizationRecord(_ account: AccountID) -> String {
    "authorization/\(encode(account.rawValue)).json"
  }

  static func authorizationLock(_ account: AccountID) -> String {
    "authorization/\(encode(account.rawValue)).lock"
  }

  static func authorizationHigh(_ account: AccountID) -> String {
    "authorization/\(encode(account.rawValue)).high"
  }

  static func authorizationPending(_ account: AccountID) -> String {
    "authorization/\(encode(account.rawValue)).pending"
  }

  static func cleanupReceipt(_ account: AccountID) -> String {
    "authorization/\(encode(account.rawValue)).cleanup"
  }

  static func predecessorStamp(_ account: AccountID) -> String {
    "authorization/\(encode(account.rawValue)).predecessor"
  }

  static func generationFile(_ account: AccountID) -> String {
    "\(accountDirectory(account))/.generation"
  }

  static func trashIdentity(_ name: String) -> String {
    "\(trashDirectory)/\(name).identity"
  }

  static func signOutRecord(_ account: AccountID) -> String {
    "authorization/\(encode(account.rawValue)).signout.json"
  }

  static let trashDirectory = "trash"

  static func trashEntry(_ name: String) -> String {
    "trash/\(name)"
  }

  static func pathToken(_ value: String) -> String {
    String(SHA256.hex(of: Data(value.utf8)).prefix(32))
  }

  static func outcome(
    _ account: AccountID,
    kind: String,
    installation: String,
    generation: UInt64,
    profile: String,
    revision: String
  ) -> String {
    let name = "\(pathToken(kind)).\(pathToken(installation)).\(generation).\(pathToken(profile)).\(pathToken(revision)).json"
    return "\(accountDirectory(account))/\(name)"
  }

  static func sessionOwner() -> String { "authorization/session" }

  static func planTransition(_ account: AccountID) -> String {
    "\(accountDirectory(account))/.plan-transition"
  }

  static func diagnostic(_ account: AccountID) -> String {
    "\(accountDirectory(account))/diagnostic.json"
  }

  static func backoff(_ account: AccountID) -> String {
    "\(accountDirectory(account))/backoff.json"
  }

  static func pause(_ account: AccountID) -> String {
    "\(accountDirectory(account))/pause.json"
  }

  static let accounts = "accounts"

  static func hiddenTemp() -> String {
    ".\(UUID().uuidString).tmp"
  }

  static func isHiddenTemp(_ name: String) -> Bool {
    guard name.count == 41, name.hasPrefix("."), name.hasSuffix(".tmp") else { return false }
    let body = name.dropFirst().dropLast(4)
    let parts = body.split(separator: "-", omittingEmptySubsequences: false)
    let lengths = [8, 4, 4, 4, 12]
    guard parts.count == lengths.count else { return false }
    return zip(parts, lengths).allSatisfy { part, length in
      part.count == length && part.utf8.allSatisfy { byte in
        (48...57).contains(byte) || (65...70).contains(byte)
      }
    }
  }

  static func containsNUL(_ text: String) -> Bool {
    text.utf8.contains(0)
  }
}
