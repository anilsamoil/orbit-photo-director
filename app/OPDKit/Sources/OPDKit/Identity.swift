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
    let bytes = Array(rawValue.utf8)
    guard bytes.count == 16, bytes[8] == UInt8(ascii: "T"), bytes[15] == UInt8(ascii: "Z") else { return nil }
    guard bytes[0..<8].allSatisfy(Self.asciiDigit), bytes[9..<15].allSatisfy(Self.asciiDigit) else { return nil }
    let year = Self.decimal(bytes, 0, 4)
    let month = Self.decimal(bytes, 4, 2)
    let day = Self.decimal(bytes, 6, 2)
    let hour = Self.decimal(bytes, 9, 2)
    let minute = Self.decimal(bytes, 11, 2)
    let second = Self.decimal(bytes, 13, 2)
    guard (1...12).contains(month), (0...23).contains(hour), (0...59).contains(minute), (0...59).contains(second) else {
      return nil
    }
    guard (1...Self.days(in: month, year: year)).contains(day) else { return nil }
    self.rawValue = rawValue
  }

  private static func asciiDigit(_ byte: UInt8) -> Bool {
    (48...57).contains(byte)
  }

  private static func decimal(_ bytes: [UInt8], _ start: Int, _ count: Int) -> Int {
    bytes[start..<(start + count)].reduce(0) { $0 * 10 + Int($1 - 48) }
  }

  private static func days(in month: Int, year: Int) -> Int {
    switch month {
    case 1, 3, 5, 7, 8, 10, 12: return 31
    case 4, 6, 9, 11: return 30
    case 2:
      let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
      return leap ? 29 : 28
    default: return 0
    }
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
