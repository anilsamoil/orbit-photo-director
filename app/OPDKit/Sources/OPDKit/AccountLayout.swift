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

  static func planTemp(_ account: AccountID, attempt: UInt64) -> String {
    "\(accountDirectory(account))/plan.\(attempt).tmp"
  }

  static let trashDirectory = "trash"

  static func trashEntry(_ name: String) -> String {
    "trash/\(name)"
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

  static func isPlanTemp(_ name: String) -> Bool {
    guard name.hasPrefix("plan."), name.hasSuffix(".tmp") else { return false }
    let middle = name.dropFirst("plan.".count).dropLast(".tmp".count)
    return !middle.isEmpty && middle.allSatisfy(\.isNumber)
  }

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
      part.count == length && part.allSatisfy { scalar in
        scalar.isNumber || ("A"..."F").contains(String(scalar))
      }
    }
  }

  static func isTrashName(_ name: String) -> Bool {
    let parts = name.split(separator: "-").map(String.init)
    let lengths = [8, 4, 4, 4, 12]
    guard parts.count == lengths.count else { return false }
    return zip(parts, lengths).allSatisfy { part, length in
      part.count == length && part.allSatisfy(\.isHexDigit)
    }
  }

  static func containsNUL(_ text: String) -> Bool {
    text.utf8.contains(0)
  }
}
