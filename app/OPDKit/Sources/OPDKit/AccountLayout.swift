/// Paths under the injected file root. Account and profile ids are hex-encoded so case variants cannot alias.
public enum AccountLayout {
  /// Directory reserved for W-31. Plan installation does not create, read, or delete it.
  public static func outboxDirectory(account: AccountID) -> String {
    "\(accountDirectory(account))/outbox"
  }

  static func encode(_ raw: String) -> String {
    raw.utf8.map { String(format: "%02x", $0) }.joined()
  }

  static func accountDirectory(_ account: AccountID) -> String {
    "accounts/\(encode(account.rawValue))"
  }

  static func stagingRoot(_ account: AccountID) -> String {
    "\(accountDirectory(account))/staging"
  }

  static func staging(_ account: AccountID, _ generation: String) -> String {
    "\(stagingRoot(account))/\(generation)"
  }

  static func generations(_ account: AccountID) -> String {
    "\(accountDirectory(account))/generations"
  }

  static func generation(_ account: AccountID, _ id: String) -> String {
    "\(generations(account))/\(id)"
  }

  static func commitFile(_ account: AccountID) -> String {
    "\(accountDirectory(account))/commit.json"
  }

  static func sessionFile(_ account: AccountID) -> String {
    "\(accountDirectory(account))/session.json"
  }

  static let trashDirectory = "trash"

  static func trashedAccount(_ account: AccountID) -> String {
    "trash/\(encode(account.rawValue))"
  }

  static let active = "active.json"
  static let retryFile = "retry.txt"

  static func currentPointer(_ account: AccountID) -> String {
    "\(accountDirectory(account))/current.json"
  }

  static func pointerNext(_ account: AccountID) -> String {
    "\(accountDirectory(account))/pointer.next"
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

  static func profileFile(generationID: String, account: AccountID, profile: String) -> String {
    "\(generation(account, generationID))/profile/\(encode(profile)).json"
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

  static let session = "active.json"
  static let accounts = "accounts"
}
