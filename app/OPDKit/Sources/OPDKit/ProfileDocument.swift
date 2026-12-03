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
  static func parse(_ data: Data) throws -> ValidatedProfileDocument {
    let value: Any
    do {
      value = try JSON.value(from: data)
    } catch {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
    guard let object = JSON.object(value), let targets = JSON.array(object["targets"] ?? NSNull()) else {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
    guard object.keys.contains("removedCuratedIds"), object.keys.contains("removedCuratedUpdatedAt") else {
      throw PlanRejection.missing("profile.removedCurated")
    }
    for target in targets where JSON.object(target) == nil {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
    let removed = try removedPair(object)
    return ValidatedProfileDocument(
      bytes: data,
      targetCount: targets.count,
      removedCuratedIDs: removed.ids,
      removedCuratedUpdatedAt: removed.updatedAt
    )
  }

  private static func removedPair(_ object: [String: Any]) throws -> (ids: [String]?, updatedAt: String?) {
    let idsValue = object["removedCuratedIds"] ?? NSNull()
    let timeValue = object["removedCuratedUpdatedAt"] ?? NSNull()
    if JSON.isNull(idsValue) && JSON.isNull(timeValue) { return (nil, nil) }
    guard let rawIDs = JSON.array(idsValue), let updatedAt = JSON.string(timeValue), !updatedAt.isEmpty else {
      throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
    }
    var ids: [String] = []
    for id in rawIDs {
      guard let text = JSON.string(id) else {
        throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
      }
      ids.append(text)
    }
    return (ids, updatedAt)
  }
}
