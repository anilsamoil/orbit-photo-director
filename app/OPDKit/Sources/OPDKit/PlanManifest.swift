import Foundation

struct PlanRejection: Error, Equatable, Sendable {
  var reason: String
  var updateNeeded: Bool
  var backsOff: Bool

  static func unreadable(_ reason: String) -> PlanRejection {
    PlanRejection(reason: reason, updateNeeded: true, backsOff: true)
  }

  static func missing(_ field: String) -> PlanRejection {
    PlanRejection(reason: "missing-field:\(field)", updateNeeded: true, backsOff: true)
  }
}

struct ArtifactRef: Equatable, Sendable {
  var key: String
  var path: String
  var sha256: String
  var byteCount: Int
}

struct PlanManifest: Equatable, Sendable {
  var version: PlanVersion
  var generatedAt: String
  var tleEpoch: String
  var artifacts: [ArtifactRef]
  var bytes: Data

  func artifact(at path: String) -> ArtifactRef? {
    artifacts.first { $0.path == path }
  }
}

enum PlanManifestParser {
  static let requiredKeys = ["passes", "top5", "top_24h", "track", "status", "targets", "tracked"]

  static func parse(_ data: Data) throws -> PlanManifest {
    let root: JSONValue
    do {
      root = try JSONValue.parse(data)
    } catch {
      throw PlanRejection.unreadable("unreadable-manifest")
    }
    guard let object = root.objectValue else { throw PlanRejection.unreadable("unreadable-manifest") }
    guard let versionText = object["version"]?.stringValue else { throw PlanRejection.missing("version") }
    guard let version = PlanVersion(versionText) else {
      throw PlanRejection(reason: "bad-version", updateNeeded: true, backsOff: true)
    }
    guard let generatedAt = nonEmpty(object["generated_at"]) else { throw PlanRejection.missing("generated_at") }
    guard let tleEpoch = nonEmpty(object["tle_epoch"]) else { throw PlanRejection.missing("tle_epoch") }
    guard let freshness = object["freshness"]?.objectValue else { throw PlanRejection.missing("freshness") }
    guard freshness["tle_hours"]?.finiteDouble != nil else { throw PlanRejection.missing("freshness.tle_hours") }
    guard freshness["cloud_hours"]?.finiteDouble != nil else { throw PlanRejection.missing("freshness.cloud_hours") }
    guard freshness["ok"]?.boolValue != nil else { throw PlanRejection.missing("freshness.ok") }
    guard let artifactsObject = object["artifacts"]?.objectValue else { throw PlanRejection.missing("artifacts") }
    let artifacts = try artifactRefs(artifactsObject, version: version)
    for key in requiredKeys where !artifacts.contains(where: { $0.key == key }) {
      throw PlanRejection.missing("artifacts.\(key)")
    }
    return PlanManifest(
      version: version,
      generatedAt: generatedAt,
      tleEpoch: tleEpoch,
      artifacts: artifacts,
      bytes: data
    )
  }

  static func validate(key: String, data: Data) throws {
    let value: JSONValue
    do {
      value = try JSONValue.parse(data)
    } catch {
      throw PlanRejection.unreadable("unreadable-artifact:\(key)")
    }
    switch key {
    case "passes", "top5", "top_24h", "targets":
      guard value.arrayValue != nil else { throw PlanRejection.unreadable("unreadable-artifact:\(key)") }
    case "status", "tracked":
      guard value.objectValue != nil else { throw PlanRejection.unreadable("unreadable-artifact:\(key)") }
    case "track":
      guard let track = value.objectValue, nonEmpty(track["tle_epoch"]) != nil else {
        throw PlanRejection.missing("track.tle_epoch")
      }
      guard let tle = track["tle"]?.objectValue, nonEmpty(tle["line1"]) != nil, nonEmpty(tle["line2"]) != nil else {
        throw PlanRejection.missing("track.tle")
      }
    default:
      break
    }
  }

  static func profileOwner(_ key: String) -> String? {
    let parts = key.split(separator: "/")
    guard parts.count == 3, parts[0] == "profiles" else { return nil }
    return String(parts[1])
  }

  private static func artifactRefs(_ object: [String: JSONValue], version: PlanVersion) throws -> [ArtifactRef] {
    var refs: [ArtifactRef] = []
    for key in object.keys.sorted() {
      if key == "profiles" {
        guard let profiles = object[key]?.objectValue else { throw PlanRejection.unreadable("unreadable-manifest") }
        for profile in profiles.keys.sorted() {
          guard ProfileID(profile) != nil, let block = profiles[profile]?.objectValue else {
            throw PlanRejection.unreadable("unreadable-manifest")
          }
          for logical in block.keys.sorted() {
            refs.append(try ref(key: "profiles/\(profile)/\(logical)", value: block[logical] ?? .null, version: version))
          }
        }
      } else {
        refs.append(try ref(key: key, value: object[key] ?? .null, version: version))
      }
    }
    return refs.sorted { $0.path < $1.path }
  }

  private static func ref(key: String, value: JSONValue, version: PlanVersion) throws -> ArtifactRef {
    guard let entry = value.objectValue,
      let path = entry["path"]?.stringValue,
      let sha = entry["sha256"]?.stringValue,
      let byteCount = JSONIntegers.exact(entry["bytes"])
    else {
      throw PlanRejection.missing("artifacts.\(key)")
    }
    guard sha.count == 64, sha.unicodeScalars.allSatisfy(isHex), sha == sha.lowercased() else {
      throw PlanRejection.missing("artifacts.\(key).sha256")
    }
    let prefix = "v/\(version.rawValue)/"
    let name = path.hasPrefix(prefix) ? String(path.dropFirst(prefix.count)) : ""
    let safeName = !name.isEmpty && !name.contains("/") && name.unicodeScalars.allSatisfy { scalar in
      (48...57).contains(scalar.value) || (65...90).contains(scalar.value) || (97...122).contains(scalar.value)
        || scalar.value == 45 || scalar.value == 95 || scalar.value == 46
    }
    guard path == prefix + name, safeName, !name.hasPrefix(".") else {
      throw PlanRejection(reason: "bad-artifact-path:\(key)", updateNeeded: true, backsOff: true)
    }
    return ArtifactRef(key: key, path: path, sha256: sha, byteCount: byteCount)
  }

  private static func nonEmpty(_ value: JSONValue?) -> String? {
    guard let text = value?.stringValue, !text.isEmpty else { return nil }
    return text
  }
}

private func isHex(_ scalar: Unicode.Scalar) -> Bool {
  (48...57).contains(scalar.value) || (97...102).contains(scalar.value)
}
