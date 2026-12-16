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
}

enum PlanManifestParser {
  static let requiredKeys = ["passes", "top5", "top_24h", "track", "status", "targets", "tracked"]

  static func parse(_ data: Data) throws -> PlanManifest {
    let scanned: JSONScan.Result
    do {
      scanned = try JSONScan.scan(data)
    } catch {
      throw PlanRejection.unreadable("unreadable-manifest")
    }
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
    let artifacts = try artifactRefs(artifactsObject, version: version, counts: scanned.counts)
    for key in requiredKeys where !artifacts.contains(where: { $0.key == key }) {
      throw PlanRejection.missing("artifacts.\(key)")
    }
    return PlanManifest(
      version: version,
      generatedAt: generatedAt,
      tleEpoch: tleEpoch,
      artifacts: artifacts
    )
  }

  static func validate(key: String, data: Data) throws {
    let value: Any
    do {
      value = try JSON.value(from: data)
    } catch {
      throw PlanRejection.unreadable("unreadable-artifact:\(key)")
    }
    if key == "ios_passes" || privatePoolOwner(key) != nil {
      guard JSON.array(value) != nil, (try? JSONScan.scan(data).duplicateKeys) == false else {
        throw PlanRejection.unreadable("unreadable-artifact:\(key)")
      }
      return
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

  static func privatePoolOwner(_ key: String) -> String? {
    guard let owner = profileOwner(key), key == "profiles/\(owner)/ios_passes" else { return nil }
    return owner
  }

  private static func artifactRefs(
    _ object: [String: Any],
    version: PlanVersion,
    counts: [JSONScan.Count]
  ) throws -> [ArtifactRef] {
    var refs: [ArtifactRef] = []
    var seen: Set<String> = []
    for key in object.keys.sorted() {
      if key != "profiles", key.lowercased() == "profiles" || (requiredKeys + ["ios_passes"]).contains(where: { $0 != key && $0.lowercased() == key.lowercased() }) {
        throw PlanRejection.unreadable("alias:\(key)")
      }
      if key.contains("/") {
        throw PlanRejection.unreadable("flat-profile-key:\(key)")
      }
      if key == "profiles" {
        guard let profiles = JSON.object(object[key] ?? NSNull()) else { throw PlanRejection.unreadable("unreadable-manifest") }
        for profile in profiles.keys.sorted() {
          guard ProfileID(profile) != nil, let block = JSON.object(profiles[profile] ?? NSNull()) else {
            throw PlanRejection.unreadable("unreadable-manifest")
          }
          for logical in block.keys.sorted() {
            if logical.contains("/") { throw PlanRejection.unreadable("flat-profile-key:profiles/\(profile)/\(logical)") }
            let flat = "profiles/\(profile)/\(logical)"
            if logical.lowercased() == "ios_passes", logical != "ios_passes" {
              throw PlanRejection.unreadable("alias:\(flat)")
            }
            guard seen.insert(flat).inserted else { throw PlanRejection.unreadable("duplicate-key") }
            refs.append(try ref(key: flat, value: block[logical] ?? NSNull(), version: version, byteCount: byteCount(counts, ["artifacts", "profiles", profile, logical])))
          }
        }
      } else {
        guard seen.insert(key).inserted else { throw PlanRejection.unreadable("duplicate-key") }
        refs.append(try ref(key: key, value: object[key] ?? NSNull(), version: version, byteCount: byteCount(counts, ["artifacts", key])))
      }
    }
    var paths: Set<String> = []
    for ref in refs where !paths.insert(ref.path.lowercased()).inserted {
      throw PlanRejection.unreadable("duplicate-key")
    }
    return refs.sorted { $0.path < $1.path }
  }

  private static func byteCount(_ counts: [JSONScan.Count], _ keys: [String]) -> Int? {
    counts.first { $0.keys == keys }?.bytes
  }

  private static func ref(key: String, value: Any, version: PlanVersion, byteCount: Int?) throws -> ArtifactRef {
    guard let entry = JSON.object(value),
      let path = JSON.string(entry["path"] ?? NSNull()),
      let sha = JSON.string(entry["sha256"] ?? NSNull()),
      let byteCount
    else {
      throw PlanRejection.missing("artifacts.\(key)")
    }
    guard sha.count == 64, sha.unicodeScalars.allSatisfy(isHex), sha == sha.lowercased() else {
      throw PlanRejection.missing("artifacts.\(key).sha256")
    }
    let prefix = "v/\(version.rawValue)/"
    if let owner = privatePoolOwner(key) {
      let expected = prefix + "private/\(owner)/ios_passes.json"
      guard ProfileDocumentParser.producerProfile(owner), path.utf8.elementsEqual(expected.utf8) else {
        throw PlanRejection.unreadable("bad-artifact-path:\(key)")
      }
      return ArtifactRef(key: key, path: path, sha256: sha, byteCount: byteCount)
    }
    let name = path.hasPrefix(prefix) ? String(path.dropFirst(prefix.count)) : ""
    let safeName = !name.isEmpty && !name.contains("/") && name.unicodeScalars.allSatisfy { scalar in
      (48...57).contains(scalar.value) || (65...90).contains(scalar.value) || (97...122).contains(scalar.value)
        || scalar.value == 45 || scalar.value == 95 || scalar.value == 46
    }
    guard path == prefix + name, safeName, !name.hasPrefix("."), !name.hasPrefix("ios_passes_"),
      (key == "ios_passes") == (name == "ios_passes.json")
    else {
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
