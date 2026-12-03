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

  func served(granting profileIDs: Set<String>) -> PlanManifest {
    let artifacts = artifacts.filter { artifact in
      guard let owner = PlanManifestParser.profileOwner(artifact.key) else { return true }
      return profileIDs.contains(owner)
    }
    return PlanManifest(
      version: version,
      generatedAt: generatedAt,
      tleEpoch: tleEpoch,
      artifacts: artifacts,
      bytes: PlanManifestParser.omittingRevoked(bytes, granting: profileIDs)
    )
  }
}

enum PlanManifestParser {
  static let requiredKeys = ["passes", "top5", "top_24h", "track", "status", "targets", "tracked"]

  static func parse(_ data: Data) throws -> PlanManifest {
    let scanned = JSONScan.scan(data)
    if scanned.duplicateKeys { throw PlanRejection.unreadable("duplicate-key") }
    let value: Any
    do {
      value = try JSON.value(from: data)
    } catch {
      throw PlanRejection.unreadable("unreadable-manifest")
    }
    guard let object = JSON.object(value) else { throw PlanRejection.unreadable("unreadable-manifest") }
    guard let versionText = JSON.string(object["version"] ?? NSNull()) else { throw PlanRejection.missing("version") }
    guard let version = PlanVersion(versionText) else {
      throw PlanRejection(reason: "bad-version", updateNeeded: true, backsOff: true)
    }
    guard let generatedAt = nonEmpty(object["generated_at"]) else { throw PlanRejection.missing("generated_at") }
    guard let tleEpoch = nonEmpty(object["tle_epoch"]) else { throw PlanRejection.missing("tle_epoch") }
    guard let freshness = JSON.object(object["freshness"] ?? NSNull()) else { throw PlanRejection.missing("freshness") }
    guard JSON.number(freshness["tle_hours"] ?? NSNull()) != nil else { throw PlanRejection.missing("freshness.tle_hours") }
    guard JSON.number(freshness["cloud_hours"] ?? NSNull()) != nil else { throw PlanRejection.missing("freshness.cloud_hours") }
    guard JSON.boolean(freshness["ok"] ?? NSNull()) != nil else { throw PlanRejection.missing("freshness.ok") }
    guard let artifactsObject = JSON.object(object["artifacts"] ?? NSNull()) else { throw PlanRejection.missing("artifacts") }
    let artifacts = try artifactRefs(artifactsObject, version: version, bytesByPath: scanned.bytesByPath)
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
    let value: Any
    do {
      value = try JSON.value(from: data)
    } catch {
      throw PlanRejection.unreadable("unreadable-artifact:\(key)")
    }
    switch key {
    case "passes", "top5", "top_24h", "targets":
      guard JSON.array(value) != nil else { throw PlanRejection.unreadable("unreadable-artifact:\(key)") }
    case "status", "tracked":
      guard JSON.object(value) != nil else { throw PlanRejection.unreadable("unreadable-artifact:\(key)") }
    case "track":
      guard let track = JSON.object(value), nonEmpty(track["tle_epoch"]) != nil else {
        throw PlanRejection.missing("track.tle_epoch")
      }
      guard let tle = JSON.object(track["tle"] ?? NSNull()), nonEmpty(tle["line1"]) != nil, nonEmpty(tle["line2"]) != nil else {
        throw PlanRejection.missing("track.tle")
      }
    default:
      if profileOwner(key) != nil, JSON.array(value) == nil, JSON.object(value) == nil {
        throw PlanRejection.unreadable("unreadable-artifact:\(key)")
      }
    }
  }

  static func profileOwner(_ key: String) -> String? {
    let parts = key.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard parts.count >= 2, parts[0] == "profiles", !parts[1].isEmpty, !parts[1].contains("/") else { return nil }
    return parts[1]
  }

  static func omittingRevoked(_ data: Data, granting profileIDs: Set<String>) -> Data {
    guard var object = try? JSON.object(JSON.value(from: data)),
      var artifacts = JSON.object(object["artifacts"] ?? NSNull())
    else { return data }
    if var profiles = JSON.object(artifacts["profiles"] ?? NSNull()) {
      for name in profiles.keys where !profileIDs.contains(name) {
        profiles.removeValue(forKey: name)
      }
      if profiles.isEmpty {
        artifacts.removeValue(forKey: "profiles")
      } else {
        artifacts["profiles"] = profiles
      }
    }
    object["artifacts"] = artifacts
    return (try? JSON.data(from: object)) ?? data
  }

  private static func artifactRefs(
    _ object: [String: Any],
    version: PlanVersion,
    bytesByPath: [String: Int]
  ) throws -> [ArtifactRef] {
    var refs: [ArtifactRef] = []
    var seen: Set<String> = []
    for key in object.keys.sorted() {
      if key == "profiles" {
        guard let profiles = JSON.object(object[key] ?? NSNull()) else { throw PlanRejection.unreadable("unreadable-manifest") }
        for profile in profiles.keys.sorted() {
          guard ProfileID(profile) != nil, let block = JSON.object(profiles[profile] ?? NSNull()) else {
            throw PlanRejection.unreadable("unreadable-manifest")
          }
          for logical in block.keys.sorted() {
            let flat = "profiles/\(profile)/\(logical)"
            guard seen.insert(flat).inserted else { throw PlanRejection.unreadable("duplicate-key") }
            refs.append(try ref(key: flat, value: block[logical] ?? NSNull(), version: version, bytesByPath: bytesByPath))
          }
        }
      } else {
        guard seen.insert(key).inserted else { throw PlanRejection.unreadable("duplicate-key") }
        refs.append(try ref(key: key, value: object[key] ?? NSNull(), version: version, bytesByPath: bytesByPath))
      }
    }
    return refs.sorted { $0.path < $1.path }
  }

  private static func ref(key: String, value: Any, version: PlanVersion, bytesByPath: [String: Int]) throws -> ArtifactRef {
    guard let entry = JSON.object(value),
      let path = JSON.string(entry["path"] ?? NSNull()),
      let sha = JSON.string(entry["sha256"] ?? NSNull()),
      let byteCount = bytesByPath[path]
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

  private static func nonEmpty(_ value: Any?) -> String? {
    guard let value, let text = JSON.string(value), !text.isEmpty else { return nil }
    return text
  }
}

private func isHex(_ scalar: Unicode.Scalar) -> Bool {
  (48...57).contains(scalar.value) || (97...102).contains(scalar.value)
}
