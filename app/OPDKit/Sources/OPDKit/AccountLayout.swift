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

  static func staging(_ account: AccountID, _ attempt: UInt64) -> String {
    "\(accountDirectory(account))/staging/\(padded(attempt))"
  }

  static func generations(_ account: AccountID) -> String {
    "\(accountDirectory(account))/generations"
  }

  static func generation(_ account: AccountID, _ id: String) -> String {
    "\(generations(account))/\(id)"
  }

  static func commits(_ account: AccountID) -> String {
    "\(accountDirectory(account))/commits"
  }

  static func commit(_ account: AccountID, _ sequence: UInt64) -> String {
    "\(commits(account))/\(padded(sequence)).json"
  }

  static func currentPointer(_ account: AccountID) -> String {
    "\(accountDirectory(account))/current.json"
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

  static func profileFile(generationID: String, account: AccountID, profile: String, removed: Bool) -> String {
    let suffix = removed ? "absent" : "json"
    return "\(generation(account, generationID))/profile/\(encode(profile)).\(suffix)"
  }

  static func padded(_ value: UInt64) -> String {
    String(format: "%016llu", value)
  }

  static let session = "session.json"
  static let accounts = "accounts"
}
