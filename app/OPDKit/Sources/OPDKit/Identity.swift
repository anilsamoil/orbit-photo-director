/// Internal account id. Plan files are stored under this id.
public struct AccountID: Hashable, Sendable, Equatable {
  public let rawValue: String

  public init?(_ rawValue: String) {
    guard Self.isPathToken(rawValue) else { return nil }
    self.rawValue = rawValue
  }

  static func isPathToken(_ rawValue: String) -> Bool {
    guard (1...64).contains(rawValue.count) else { return false }
    return rawValue.unicodeScalars.allSatisfy { scalar in
      (48...57).contains(scalar.value) || (65...90).contains(scalar.value)
        || (97...122).contains(scalar.value) || scalar.value == 45 || scalar.value == 95
    }
  }
}

/// Selected profile id inside one account installation.
public struct ProfileID: Hashable, Sendable, Equatable {
  public let rawValue: String

  public init?(_ rawValue: String) {
    guard AccountID.isPathToken(rawValue) else { return nil }
    self.rawValue = rawValue
  }
}

/// Generator tick slug `YYYYMMDDTHHMMSSZ`. Newer slugs sort after older ones.
public struct PlanVersion: Hashable, Sendable, Equatable, Comparable {
  public let rawValue: String

  public init?(_ rawValue: String) {
    let characters = Array(rawValue)
    guard characters.count == 16, characters[8] == "T", characters[15] == "Z" else { return nil }
    guard characters[0..<8].allSatisfy(\.isNumber), characters[9..<15].allSatisfy(\.isNumber) else {
      return nil
    }
    self.rawValue = rawValue
  }

  public static func < (lhs: PlanVersion, rhs: PlanVersion) -> Bool {
    lhs.rawValue < rhs.rawValue
  }
}

/// One activation of an account on this device. The token changes on every switch, including a switch back.
public struct Activation: Equatable, Sendable {
  public let token: UInt64
  public let accountID: AccountID?
  public let profileID: ProfileID?

  public static let signedOut = Activation(token: 0, accountID: nil, profileID: nil)
}
