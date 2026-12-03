import Foundation

/// A validated targets response. `bytes` are the body that passed the check.
public struct ValidatedProfileDocument: Sendable, Equatable {
  public let bytes: Data
  public let targetCount: Int
  public let removedCuratedIDs: [String]?
  public let removedCuratedUpdatedAt: String?

  public init(bytes: Data, targetCount: Int, removedCuratedIDs: [String]?, removedCuratedUpdatedAt: String?) {
    self.bytes = bytes
    self.targetCount = targetCount
    self.removedCuratedIDs = removedCuratedIDs
    self.removedCuratedUpdatedAt = removedCuratedUpdatedAt
  }
}

enum ProfileDocumentParser {
  static func parse(_ data: Data, profile: ProfileID) throws -> ValidatedProfileDocument {
    let value: Any
    do {
      value = try JSON.value(from: data)
    } catch {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
    guard let object = JSON.object(value), let targets = JSON.array(object["targets"] ?? NSNull()) else {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
    guard object["removedCuratedIds"] != nil, object["removedCuratedUpdatedAt"] != nil else {
      throw PlanRejection.missing("profile.removedCurated")
    }
    for target in targets {
      try validateTarget(target, profile: profile)
    }
    let removed = try removedPair(object)
    return ValidatedProfileDocument(
      bytes: data,
      targetCount: targets.count,
      removedCuratedIDs: removed.ids,
      removedCuratedUpdatedAt: removed.updatedAt
    )
  }

  static func validTimestamp(_ text: String) -> Bool {
    let bytes = Array(text.utf8)
    guard bytes.count >= 20 else { return false }
    guard bytes[4] == UInt8(ascii: "-"),
      bytes[7] == UInt8(ascii: "-"),
      bytes[10] == UInt8(ascii: "T"),
      bytes[13] == UInt8(ascii: ":"),
      bytes[16] == UInt8(ascii: ":")
    else { return false }
    let digits = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18]
    guard digits.allSatisfy({ (48...57).contains(bytes[$0]) }) else { return false }
    if bytes.count == 20 {
      guard bytes[19] == UInt8(ascii: "Z") else { return false }
    } else {
      guard bytes[19] == UInt8(ascii: "."), bytes[bytes.count - 1] == UInt8(ascii: "Z"), bytes.count >= 22 else {
        return false
      }
      guard bytes[20..<(bytes.count - 1)].allSatisfy({ (48...57).contains($0) }) else { return false }
    }
    let year = decimal(bytes, 0, 4)
    let month = decimal(bytes, 5, 2)
    let day = decimal(bytes, 8, 2)
    let hour = decimal(bytes, 11, 2)
    let minute = decimal(bytes, 14, 2)
    let second = decimal(bytes, 17, 2)
    guard (1...12).contains(month), (0...23).contains(hour), (0...59).contains(minute), (0...59).contains(second) else {
      return false
    }
    return (1...days(in: month, year: year)).contains(day)
  }

  private static func validateTarget(_ value: Any, profile: ProfileID) throws {
    guard let fields = JSON.object(value),
      let id = JSON.string(fields["id"] ?? NSNull()),
      personalID(id, profile: profile.rawValue),
      let name = JSON.string(fields["name"] ?? NSNull()),
      !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      name.utf16.count <= 200,
      let lat = JSON.number(fields["lat"] ?? NSNull()),
      (-90...90).contains(lat),
      let lon = JSON.number(fields["lon"] ?? NSNull()),
      (-180...180).contains(lon),
      let priority = JSON.integer(fields["priority"] ?? NSNull()),
      (1...10).contains(priority),
      let createdAt = JSON.string(fields["createdAt"] ?? NSNull()),
      validTimestamp(createdAt)
    else {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
  }

  private static func personalID(_ id: String, profile: String) -> Bool {
    guard producerProfile(profile) else { return false }
    let prefix = "personal:\(profile):"
    guard id.hasPrefix(prefix) else { return false }
    let token = id.dropFirst(prefix.count)
    guard (1...128).contains(token.count) else { return false }
    return token.unicodeScalars.allSatisfy { scalar in
      (48...57).contains(scalar.value) || (65...90).contains(scalar.value) || (97...122).contains(scalar.value)
        || scalar.value == 45 || scalar.value == 95
    }
  }

  private static func producerProfile(_ profile: String) -> Bool {
    let scalars = Array(profile.unicodeScalars)
    guard (1...32).contains(scalars.count) else { return false }
    guard let first = scalars.first else { return false }
    let head = (48...57).contains(first.value) || (97...122).contains(first.value)
    return head && scalars.dropFirst().allSatisfy { scalar in
      (48...57).contains(scalar.value) || (97...122).contains(scalar.value) || scalar.value == 45
    }
  }

  private static func removedPair(_ object: [String: Any]) throws -> (ids: [String]?, updatedAt: String?) {
    let idsValue = object["removedCuratedIds"] ?? NSNull()
    let timeValue = object["removedCuratedUpdatedAt"] ?? NSNull()
    if JSON.isNull(idsValue), JSON.isNull(timeValue) { return (nil, nil) }
    guard let rawIDs = JSON.array(idsValue), let updatedAt = JSON.string(timeValue), validTimestamp(updatedAt) else {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
    var ids: [String] = []
    for id in rawIDs {
      guard let text = JSON.string(id), removedID(text) else {
        throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
      }
      ids.append(text)
    }
    return (ids, updatedAt)
  }

  private static func removedID(_ text: String) -> Bool {
    let scalars = Array(text.unicodeScalars)
    guard (1...64).contains(scalars.count) else { return false }
    guard let first = scalars.first else { return false }
    let head = (48...57).contains(first.value) || (97...122).contains(first.value)
    return head && scalars.dropFirst().allSatisfy { scalar in
      (48...57).contains(scalar.value) || (97...122).contains(scalar.value) || scalar.value == 45
    }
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
}
