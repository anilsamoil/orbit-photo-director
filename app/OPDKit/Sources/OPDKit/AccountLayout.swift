/// Paths under the injected file root.
public enum AccountLayout {
  /// Directory reserved for W-31. Plan installation does not create, read, or delete it.
  public static func outboxDirectory(account: AccountID) -> String {
    "\(accountDirectory(account))/outbox"
  }

  static func accountDirectory(_ account: AccountID) -> String {
    "accounts/\(account.rawValue)"
  }

  static func stagingRoot(_ account: AccountID) -> String {
    "\(accountDirectory(account))/staging"
  }

  static func staging(_ account: AccountID, _ attempt: String) -> String {
    "\(stagingRoot(account))/\(attempt)"
  }

  static func generations(_ account: AccountID) -> String {
    "\(accountDirectory(account))/generations"
  }

  static func generation(_ account: AccountID, _ attempt: String) -> String {
    "\(generations(account))/\(attempt)"
  }

  static func currentPointer(_ account: AccountID) -> String {
    "\(accountDirectory(account))/current.json"
  }

  static func nextAttempt(_ account: AccountID) -> String {
    "\(accountDirectory(account))/next-attempt.json"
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

  static let session = "session.json"
  static let accounts = "accounts"
}
