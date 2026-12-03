import CoreFoundation
import Foundation

enum JSON {
  static func value(from data: Data) throws -> Any {
    try JSONSerialization.jsonObject(with: data)
  }

  static func data(from object: Any) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  static func object(_ value: Any) -> [String: Any]? {
    value as? [String: Any]
  }

  static func array(_ value: Any) -> [Any]? {
    value as? [Any]
  }

  static func string(_ value: Any) -> String? {
    value as? String
  }

  static func isNull(_ value: Any) -> Bool {
    value is NSNull
  }

  static func boolean(_ value: Any) -> Bool? {
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
    return number.boolValue
  }

  static func integer(_ value: Any) -> Int? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let double = number.doubleValue
    guard double.isFinite, double.rounded() == double, double >= 0, double <= Double(Int.max) else { return nil }
    return Int(double)
  }

  static func number(_ value: Any) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let double = number.doubleValue
    guard double.isFinite else { return nil }
    return double
  }
}
