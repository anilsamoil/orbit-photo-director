import CoreFoundation
import Foundation

enum JSONParseError: Error {
  case invalid
}

enum JSONValue: Equatable {
  case object([String: JSONValue])
  case array([JSONValue])
  case string(String)
  case int(Int)
  case double(Double)
  case bool(Bool)
  case null

  var objectValue: [String: JSONValue]? {
    if case .object(let value) = self { return value }
    return nil
  }

  var arrayValue: [JSONValue]? {
    if case .array(let value) = self { return value }
    return nil
  }

  var stringValue: String? {
    if case .string(let value) = self { return value }
    return nil
  }

  var boolValue: Bool? {
    if case .bool(let value) = self { return value }
    return nil
  }

  var finiteDouble: Double? {
    switch self {
    case .double(let value):
      return value.isFinite ? value : nil
    case .int(let value):
      return Double(value)
    default:
      return nil
    }
  }

  static func parse(_ data: Data) throws -> JSONValue {
    var parser = JSONParser(bytes: Array(data))
    return try parser.parse()
  }
}

enum JSONIntegers {
  static func exact(_ value: JSONValue?) -> Int? {
    guard let value, case .int(let number) = value, number >= 0 else { return nil }
    return number
  }
}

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
    return Int(exactly: number.doubleValue).flatMap { $0 >= 0 ? $0 : nil }
  }

  static func number(_ value: Any) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let double = number.doubleValue
    guard double.isFinite else { return nil }
    return double
  }
}

private struct JSONParser {
  var bytes: [UInt8]
  var index = 0

  mutating func parse() throws -> JSONValue {
    let value = try parseValue(depth: 0)
    skip()
    guard index == bytes.count else { throw JSONParseError.invalid }
    return value
  }

  private mutating func parseValue(depth: Int) throws -> JSONValue {
    guard depth < 32 else { throw JSONParseError.invalid }
    skip()
    guard index < bytes.count else { throw JSONParseError.invalid }
    switch bytes[index] {
    case UInt8(ascii: "n"):
      try literal("null")
      return .null
    case UInt8(ascii: "t"):
      try literal("true")
      return .bool(true)
    case UInt8(ascii: "f"):
      try literal("false")
      return .bool(false)
    case UInt8(ascii: "\""):
      return .string(try parseString())
    case UInt8(ascii: "{"):
      return .object(try parseObject(depth: depth))
    case UInt8(ascii: "["):
      return .array(try parseArray(depth: depth))
    case UInt8(ascii: "-"), UInt8(ascii: "0")...UInt8(ascii: "9"):
      return try parseNumber()
    default:
      throw JSONParseError.invalid
    }
  }

  private mutating func parseObject(depth: Int) throws -> [String: JSONValue] {
    index += 1
    skip()
    var object: [String: JSONValue] = [:]
    if take(UInt8(ascii: "}")) { return object }
    while true {
      let key = try parseString()
      skip()
      guard take(UInt8(ascii: ":")) else { throw JSONParseError.invalid }
      guard object[key] == nil else { throw JSONParseError.invalid }
      object[key] = try parseValue(depth: depth + 1)
      skip()
      if take(UInt8(ascii: "}")) { return object }
      guard take(UInt8(ascii: ",")) else { throw JSONParseError.invalid }
      skip()
    }
  }

  private mutating func parseArray(depth: Int) throws -> [JSONValue] {
    index += 1
    skip()
    var values: [JSONValue] = []
    if take(UInt8(ascii: "]")) { return values }
    while true {
      values.append(try parseValue(depth: depth + 1))
      skip()
      if take(UInt8(ascii: "]")) { return values }
      guard take(UInt8(ascii: ",")) else { throw JSONParseError.invalid }
      skip()
    }
  }

  private mutating func parseString() throws -> String {
    guard take(UInt8(ascii: "\"")) else { throw JSONParseError.invalid }
    var decoded: [UInt8] = []
    while index < bytes.count {
      let byte = bytes[index]
      index += 1
      if byte == UInt8(ascii: "\"") {
        guard let text = String(bytes: decoded, encoding: .utf8) else { throw JSONParseError.invalid }
        return text
      }
      if byte == UInt8(ascii: "\\") {
        guard index < bytes.count else { throw JSONParseError.invalid }
        let escaped = bytes[index]
        index += 1
        switch escaped {
        case UInt8(ascii: "\""), UInt8(ascii: "\\"), UInt8(ascii: "/"):
          decoded.append(escaped)
        case UInt8(ascii: "b"):
          decoded.append(0x08)
        case UInt8(ascii: "f"):
          decoded.append(0x0C)
        case UInt8(ascii: "n"):
          decoded.append(0x0A)
        case UInt8(ascii: "r"):
          decoded.append(0x0D)
        case UInt8(ascii: "t"):
          decoded.append(0x09)
        case UInt8(ascii: "u"):
          let scalar = try unicodeEscape()
          var buffer: [UInt8] = []
          buffer.append(contentsOf: String(scalar).utf8)
          decoded.append(contentsOf: buffer)
        default:
          throw JSONParseError.invalid
        }
      } else if byte < 0x20 {
        throw JSONParseError.invalid
      } else {
        decoded.append(byte)
      }
    }
    throw JSONParseError.invalid
  }

  private mutating func unicodeEscape() throws -> Unicode.Scalar {
    guard index + 4 <= bytes.count else { throw JSONParseError.invalid }
    var code = 0
    for _ in 0..<4 {
      let byte = bytes[index]
      index += 1
      code *= 16
      switch byte {
      case UInt8(ascii: "0")...UInt8(ascii: "9"):
        code += Int(byte - UInt8(ascii: "0"))
      case UInt8(ascii: "a")...UInt8(ascii: "f"):
        code += Int(byte - UInt8(ascii: "a")) + 10
      case UInt8(ascii: "A")...UInt8(ascii: "F"):
        code += Int(byte - UInt8(ascii: "A")) + 10
      default:
        throw JSONParseError.invalid
      }
    }
    guard let scalar = Unicode.Scalar(code), code < 0xD800 || code > 0xDFFF else { throw JSONParseError.invalid }
    return scalar
  }

  private mutating func parseNumber() throws -> JSONValue {
    let start = index
    if take(UInt8(ascii: "-")) && index >= bytes.count { throw JSONParseError.invalid }
    guard index < bytes.count, isDigit(bytes[index]) else { throw JSONParseError.invalid }
    if bytes[index] == UInt8(ascii: "0") {
      index += 1
    } else {
      while index < bytes.count, isDigit(bytes[index]) { index += 1 }
    }
    var fraction = false
    if index < bytes.count, bytes[index] == UInt8(ascii: ".") {
      fraction = true
      index += 1
      guard index < bytes.count, isDigit(bytes[index]) else { throw JSONParseError.invalid }
      while index < bytes.count, isDigit(bytes[index]) { index += 1 }
    }
    if index < bytes.count, bytes[index] == UInt8(ascii: "e") || bytes[index] == UInt8(ascii: "E") {
      fraction = true
      index += 1
      if index < bytes.count, bytes[index] == UInt8(ascii: "+") || bytes[index] == UInt8(ascii: "-") { index += 1 }
      guard index < bytes.count, isDigit(bytes[index]) else { throw JSONParseError.invalid }
      while index < bytes.count, isDigit(bytes[index]) { index += 1 }
    }
    let literal = try text(start, index)
    if fraction {
      guard let value = Double(literal), value.isFinite else { throw JSONParseError.invalid }
      return .double(value)
    }
    guard let value = Int(literal) else { throw JSONParseError.invalid }
    return .int(value)
  }

  private mutating func literal(_ text: String) throws {
    for byte in text.utf8 {
      guard index < bytes.count, bytes[index] == byte else { throw JSONParseError.invalid }
      index += 1
    }
  }

  private mutating func skip() {
    while index < bytes.count, isSpace(bytes[index]) { index += 1 }
  }

  private mutating func take(_ byte: UInt8) -> Bool {
    guard index < bytes.count, bytes[index] == byte else { return false }
    index += 1
    return true
  }

  private func text(_ start: Int, _ end: Int) throws -> String {
    guard let value = String(bytes: bytes[start..<end], encoding: .utf8) else { throw JSONParseError.invalid }
    return value
  }

  private func isDigit(_ byte: UInt8) -> Bool {
    (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte)
  }

  private func isSpace(_ byte: UInt8) -> Bool {
    byte == 0x20 || byte == 0x09 || byte == 0x0A || byte == 0x0D
  }
}
