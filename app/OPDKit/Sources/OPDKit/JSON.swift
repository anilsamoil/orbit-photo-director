import CoreFoundation
import Foundation

enum JSONScan {
  struct Key: Hashable {
    var keys: [String]
  }

  struct Count {
    var keys: [String]
    var bytes: Int
  }

  struct Result {
    var duplicateFields: Bool
    // Plan readers also require one byte count per artifact path. An array of
    // file entries legitimately repeats that path in separate objects.
    var duplicateKeys: Bool { duplicateFields || seen.count != counts.count }
    var seen: Set<Key>
    var counts: [Count]
    var rootIntegers: [String: String]
  }

  static let maxDepth = 32

  static func scan(_ data: Data) throws -> Result {
    var scanner = Scanner(bytes: Array(data))
    return try scanner.scanDocument()
  }
}

enum JSONIntegers {
  static func exact(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    return Int(exactly: number.doubleValue).flatMap { $0 >= 0 ? $0 : nil }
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
    JSONIntegers.exact(value)
  }

  static func number(_ value: Any) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let double = number.doubleValue
    guard double.isFinite else { return nil }
    return double
  }
}

private struct Scanner {
  var bytes: [UInt8]
  var index = 0

  mutating func scanDocument() throws -> JSONScan.Result {
    var result = JSONScan.Result(duplicateFields: false, seen: [], counts: [], rootIntegers: [:])
    try parseValue(into: &result, depth: 0, keys: [])
    skip()
    return result
  }

  private mutating func parseValue(into result: inout JSONScan.Result, depth: Int, keys: [String]) throws {
    if depth > JSONScan.maxDepth { throw ScanError.invalid }
    skip()
    guard index < bytes.count else { throw ScanError.invalid }
    switch bytes[index] {
    case UInt8(ascii: "n"):
      try literal("null")
    case UInt8(ascii: "t"):
      try literal("true")
    case UInt8(ascii: "f"):
      try literal("false")
    case UInt8(ascii: "\""):
      _ = try parseString()
    case UInt8(ascii: "{"):
      try parseObject(into: &result, depth: depth + 1, keys: keys)
    case UInt8(ascii: "["):
      try parseArray(into: &result, depth: depth + 1, keys: keys)
    case UInt8(ascii: "-"), UInt8(ascii: "0")...UInt8(ascii: "9"):
      _ = try parseNumber()
    default:
      throw ScanError.invalid
    }
  }

  private mutating func parseObject(into result: inout JSONScan.Result, depth: Int, keys: [String]) throws {
    if depth > JSONScan.maxDepth { throw ScanError.invalid }
    index += 1
    skip()
    var seen: Set<String> = []
    var byteCount: Int?
    if take(UInt8(ascii: "}")) {
      record(keys: keys, bytes: byteCount, into: &result)
      return
    }
    while true {
      let key = try parseString()
      if !seen.insert(key).inserted { result.duplicateFields = true }
      skip()
      guard take(UInt8(ascii: ":")) else { throw ScanError.invalid }
      let child = keys + [key]
      if keys.isEmpty {
        skip()
        let start = index
        if let token = try rootIntegerToken() {
          result.rootIntegers[key] = token
        } else {
          index = start
          try parseValue(into: &result, depth: depth, keys: child)
        }
      } else if key == "bytes" {
        skip()
        if let integer = try parseIntegerLiteral() {
          byteCount = integer
        } else {
          try parseValue(into: &result, depth: depth, keys: child)
        }
      } else {
        try parseValue(into: &result, depth: depth, keys: child)
      }
      skip()
      if take(UInt8(ascii: "}")) {
        record(keys: keys, bytes: byteCount, into: &result)
        return
      }
      guard take(UInt8(ascii: ",")) else { throw ScanError.invalid }
      skip()
    }
  }

  private mutating func parseArray(into result: inout JSONScan.Result, depth: Int, keys: [String]) throws {
    if depth > JSONScan.maxDepth { throw ScanError.invalid }
    index += 1
    skip()
    if take(UInt8(ascii: "]")) { return }
    while true {
      try parseValue(into: &result, depth: depth, keys: keys)
      skip()
      if take(UInt8(ascii: "]")) { return }
      guard take(UInt8(ascii: ",")) else { throw ScanError.invalid }
      skip()
    }
  }

  private func record(keys: [String], bytes: Int?, into result: inout JSONScan.Result) {
    guard let bytes, !keys.isEmpty else { return }
    result.seen.insert(JSONScan.Key(keys: keys))
    result.counts.append(JSONScan.Count(keys: keys, bytes: bytes))
  }

  private mutating func parseString() throws -> String {
    guard take(UInt8(ascii: "\"")) else { throw ScanError.invalid }
    var units: [UInt16] = []
    while index < bytes.count {
      let byte = bytes[index]
      index += 1
      if byte == UInt8(ascii: "\"") { return String(utf16CodeUnits: units, count: units.count) }
      if byte == UInt8(ascii: "\\") {
        guard index < bytes.count else { throw ScanError.invalid }
        let escaped = bytes[index]
        index += 1
        switch escaped {
        case UInt8(ascii: "\""), UInt8(ascii: "\\"), UInt8(ascii: "/"):
          units.append(UInt16(escaped))
        case UInt8(ascii: "b"):
          units.append(0x08)
        case UInt8(ascii: "f"):
          units.append(0x0C)
        case UInt8(ascii: "n"):
          units.append(0x0A)
        case UInt8(ascii: "r"):
          units.append(0x0D)
        case UInt8(ascii: "t"):
          units.append(0x09)
        case UInt8(ascii: "u"):
          let code = try unicodeUnit()
          units.append(code)
          if (0xD800...0xDBFF).contains(code) {
            guard index + 1 < bytes.count, bytes[index] == UInt8(ascii: "\\"), bytes[index + 1] == UInt8(ascii: "u") else {
              throw ScanError.invalid
            }
            index += 2
            units.append(try unicodeUnit())
          }
        default:
          throw ScanError.invalid
        }
      } else if byte < 0x20 {
        throw ScanError.invalid
      } else {
        let text = String(decoding: [byte], as: UTF8.self)
        if byte < 0x80 {
          units.append(UInt16(byte))
        } else {
          index -= 1
          let scalar = try utf8Scalar()
          var pair: [UInt16] = []
          pair.reserveCapacity(2)
          scalar.utf16.forEach { pair.append($0) }
          units.append(contentsOf: pair)
        }
        _ = text
      }
    }
    throw ScanError.invalid
  }

  private mutating func utf8Scalar() throws -> Unicode.Scalar {
    guard index < bytes.count else { throw ScanError.invalid }
    let first = bytes[index]
    let width: Int
    let bits: UInt32
    if first & 0xE0 == 0xC0 {
      width = 2
      bits = UInt32(first & 0x1F)
    } else if first & 0xF0 == 0xE0 {
      width = 3
      bits = UInt32(first & 0x0F)
    } else if first & 0xF8 == 0xF0 {
      width = 4
      bits = UInt32(first & 0x07)
    } else {
      throw ScanError.invalid
    }
    guard index + width <= bytes.count else { throw ScanError.invalid }
    var value = bits
    for offset in 1..<width {
      let next = bytes[index + offset]
      guard next & 0xC0 == 0x80 else { throw ScanError.invalid }
      value = (value << 6) | UInt32(next & 0x3F)
    }
    index += width
    guard let scalar = Unicode.Scalar(value) else { throw ScanError.invalid }
    return scalar
  }

  private mutating func unicodeUnit() throws -> UInt16 {
    guard index + 4 <= bytes.count else { throw ScanError.invalid }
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
        throw ScanError.invalid
      }
    }
    return UInt16(code)
  }

  private mutating func rootIntegerToken() throws -> String? {
    guard index < bytes.count else { return nil }
    let start = index
    if bytes[index] == UInt8(ascii: "0") {
      index += 1
    } else if (UInt8(ascii: "1")...UInt8(ascii: "9")).contains(bytes[index]) {
      while index < bytes.count, (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(bytes[index]) { index += 1 }
    } else {
      return nil
    }
    if index < bytes.count, bytes[index] == UInt8(ascii: ".") || bytes[index] == UInt8(ascii: "e") || bytes[index] == UInt8(ascii: "E") {
      index = start
      return nil
    }
    let token = String(decoding: bytes[start..<index], as: UTF8.self)
    guard let value = UInt64(token), String(value) == token else {
      index = start
      return nil
    }
    return token
  }

  private mutating func parseIntegerLiteral() throws -> Int? {
    guard index < bytes.count else { return nil }
    let start = index
    if bytes[index] == UInt8(ascii: "-") { return nil }
    if bytes[index] == UInt8(ascii: "0") {
      index += 1
    } else if (UInt8(ascii: "1")...UInt8(ascii: "9")).contains(bytes[index]) {
      while index < bytes.count, (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(bytes[index]) { index += 1 }
    } else {
      return nil
    }
    if index < bytes.count, bytes[index] == UInt8(ascii: ".") || bytes[index] == UInt8(ascii: "e") || bytes[index] == UInt8(ascii: "E") {
      index = start
      return nil
    }
    let literal = String(decoding: bytes[start..<index], as: UTF8.self)
    return Int(literal)
  }

  private mutating func parseNumber() throws {
    if take(UInt8(ascii: "-")) && index >= bytes.count { throw ScanError.invalid }
    guard index < bytes.count, (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(bytes[index]) else { throw ScanError.invalid }
    if bytes[index] == UInt8(ascii: "0") {
      index += 1
    } else {
      while index < bytes.count, (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(bytes[index]) { index += 1 }
    }
    if index < bytes.count, bytes[index] == UInt8(ascii: ".") {
      index += 1
      guard index < bytes.count, (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(bytes[index]) else { throw ScanError.invalid }
      while index < bytes.count, (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(bytes[index]) { index += 1 }
    }
    if index < bytes.count, bytes[index] == UInt8(ascii: "e") || bytes[index] == UInt8(ascii: "E") {
      index += 1
      if index < bytes.count, bytes[index] == UInt8(ascii: "+") || bytes[index] == UInt8(ascii: "-") { index += 1 }
      guard index < bytes.count, (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(bytes[index]) else { throw ScanError.invalid }
      while index < bytes.count, (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(bytes[index]) { index += 1 }
    }
  }

  private mutating func literal(_ text: String) throws {
    for byte in text.utf8 {
      guard index < bytes.count, bytes[index] == byte else { throw ScanError.invalid }
      index += 1
    }
  }

  private mutating func skip() {
    while index < bytes.count {
      let byte = bytes[index]
      if byte == 0x20 || byte == 0x09 || byte == 0x0A || byte == 0x0D {
        index += 1
      } else {
        break
      }
    }
  }

  private mutating func take(_ byte: UInt8) -> Bool {
    guard index < bytes.count, bytes[index] == byte else { return false }
    index += 1
    return true
  }
}

private enum ScanError: Error {
  case invalid
}
