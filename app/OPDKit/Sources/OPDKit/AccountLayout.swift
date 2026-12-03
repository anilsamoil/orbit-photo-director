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

  static func padded(_ value: UInt64) -> String {
    var digits: [Character] = []
    var rest = value
    for _ in 0..<16 {
      digits.append(Character(UnicodeScalar(UInt8(ascii: "0") + UInt8(rest % 10))))
      rest /= 10
    }
    return String(digits.reversed())
  }

  static func safeGeneration(_ id: String) -> Bool {
    guard (1...64).contains(id.count), !id.hasPrefix("-") else { return false }
    return id.unicodeScalars.allSatisfy { scalar in
      (48...57).contains(scalar.value) || (97...102).contains(scalar.value) || scalar.value == 45
    }
  }

  static let accounts = "accounts"

  static func containsNUL(_ text: String) -> Bool {
    text.utf8.contains(0)
  }
}
