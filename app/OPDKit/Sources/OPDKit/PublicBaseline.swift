import Foundation

/// One immutable public startup snapshot. Its index digest comes from the trusted
/// bundle inventory. Never look up unknown paths on disk or in an account store.
public struct PublicBaseline: Sendable {
  public let version: String
  public let snapshot: Data
  private let routes: [String: Data]

  public func response(path: String) -> Data? { routes[path] }

  private static let artifacts = ["passes", "top5", "top_24h", "track", "targets"]
  private static let empty = ["passes", "top5", "top_24h"]

  private static func object(_ data: Data, keys: Set<String>) throws -> [String: Any] {
    guard try !JSONScan.scan(data).duplicateKeys,
      let value = try JSON.value(from: data) as? [String: Any],
      Set(value.keys) == keys else { throw InvalidBaseline() }
    return value
  }

  // Hash of the independently reviewed, canonical public targets payload.
  private static let targetsSHA = "323c19f3eb9c5064333fc4f4c1eb1e397813104e72aabad2d119ed749efcc384"

  private static func isDigest(_ text: String) -> Bool {
    text.utf8.count == 64 && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  private static func line(_ text: String, number: Int) -> Bool {
    guard text.hasPrefix("\(number) 25544"), text.utf8.count == 69,
      text.utf8.allSatisfy({ (32...126).contains($0) }), let last = text.utf8.last else { return false }
    let total = text.utf8.dropLast().reduce(0) { sum, c in
      sum + ((48...57).contains(c) ? Int(c - 48) : (c == 45 ? 1 : 0))
    }
    return Int(last) == total % 10 + 48
  }

  private static func validateElements(_ tle: [String: String], epoch: String, at: Date, age: Double) throws {
    guard tle.count == 2, let first = tle["line1"], let second = tle["line2"],
      line(first, number: 1), line(second, number: 2) else { throw InvalidBaseline() }
    let stamp = Array(first.utf8)[18..<32]
    guard stamp[23] == 46, stamp.enumerated().allSatisfy({ $0.offset == 5 || (48...57).contains($0.element) }),
      let yy = Int(String(decoding: stamp[18..<20], as: UTF8.self)),
      let day = Int(String(decoding: stamp[20..<23], as: UTF8.self)), (1...366).contains(day),
      let fraction = Int(String(decoding: stamp[24..<32], as: UTF8.self)) else { throw InvalidBaseline() }
    let year = yy < 57 ? 2000 + yy : 1900 + yy
    let iso = ISO8601DateFormatter()
    guard let jan = iso.date(from: "\(year)-01-01T00:00:00Z") else { throw InvalidBaseline() }
    // One unit in the eight-place fractional day is exactly 864 microseconds.
    let micros = fraction * 864
    let seconds = jan.addingTimeInterval(Double((day - 1) * 86400 + micros / 1_000_000))
    let rest = micros % 1_000_000
    let suffix = rest == 0 ? "Z" : String(format: ".%06dZ", rest)
    let expected = iso.string(from: seconds).dropLast() + suffix
    let elapsed = at.timeIntervalSince(seconds) * 1_000_000 - Double(rest)
    guard expected.hasPrefix("\(year)-"), epoch == expected, elapsed >= 0,
      abs(age * 3_600_000_000 - elapsed) < 0.5 else { throw InvalidBaseline() }
  }

  private static func validateTrack(_ track: [String: Any], at: Date, epoch: String, age: Double) throws {
    guard Set(track.keys) == ["iss_polynomial", "track_points", "tle", "tle_epoch", "tle_age_hours", "tle_freshness_factor"],
      track["tle_epoch"] as? String == epoch,
      JSON.number(track["tle_age_hours"] ?? NSNull()) == age,
      let factor = JSON.number(track["tle_freshness_factor"] ?? NSNull()),
      abs(factor - max(0.5, 1 - max(0, age - 24) / 12 * 0.1)) < 1e-12,
      let tle = track["tle"] as? [String: String],
      let poly = track["iss_polynomial"] as? [String: Any],
      Set(poly.keys) == ["start", "duration_seconds", "polynomial_order", "lat_coeffs", "lon_coeffs"],
      poly["start"] as? String == ISO8601DateFormatter().string(from: at),
      JSONIntegers.exact(poly["duration_seconds"]) == 7200, JSONIntegers.exact(poly["polynomial_order"]) == 11,
      let points = track["track_points"] as? [[Any]], points.count == 745 else { throw InvalidBaseline() }
    try validateElements(tle, epoch: epoch, at: at, age: age)
    for key in ["lat_coeffs", "lon_coeffs"] {
      guard let series = poly[key] as? [Any], series.count == 12,
        series.allSatisfy({ JSON.number($0) != nil }) else { throw InvalidBaseline() }
    }
    for (i, point) in points.enumerated() {
      guard point.count == 3, JSONIntegers.exact(point[0]) == i * 30,
        let lat = JSON.number(point[1]), abs(lat) <= 90,
        let lon = JSON.number(point[2]), abs(lon) <= 180 else { throw InvalidBaseline() }
    }
  }

  public init(index: Data, sha256: String, load: (String) throws -> Data) throws {
    guard SHA256.hex(of: index) == sha256 else { throw InvalidBaseline() }
    let descriptor = try Self.object(index, keys: ["schema", "startup", "routes", "snapshot", "elements_sha256"])
    guard JSONIntegers.exact(descriptor["schema"]) == 1,
      let elementsHash = descriptor["elements_sha256"] as? String, Self.isDigest(elementsHash),
      let startup = descriptor["startup"] as? [String: String],
      startup.count == 2, startup["kind"] == "public",
      let version = startup["snapshotVersion"], version.hasPrefix("baseline-"),
      Self.isDigest(String(version.dropFirst(9))),
      let entries = descriptor["routes"] as? [String: [String: Any]]
    else { throw InvalidBaseline() }
    self.version = version

    func read(_ ref: [String: Any]?, path: String) throws -> Data {
      guard let ref, ref.count == 3, ref["path"] as? String == path,
        let size = JSONIntegers.exact(ref["bytes"]), size > 0, size <= PlanLimits.maxFileBytes
      else { throw InvalidBaseline() }
      let data = try load(path)
      guard data.count == size, SHA256.hex(of: data) == ref["sha256"] as? String else { throw InvalidBaseline() }
      return data
    }

    let manifest = try read(entries["/manifest.json"], path: "manifest.json")
    let document = try Self.object(manifest, keys: [
      "version", "generated_at", "tle_epoch", "cloud_composite_hour", "target_data_version",
      "build_version", "freshness", "artifacts"
    ])
    guard document["version"] as? String == version,
      document["build_version"] as? String == "baseline-1",
      let generated = document["generated_at"] as? String,
      let date = ISO8601DateFormatter().date(from: generated),
      ISO8601DateFormatter().string(from: date) == generated,
      let epoch = document["tle_epoch"] as? String,
      let refs = document["artifacts"] as? [String: [String: Any]],
      Set(refs.keys) == Set(Self.artifacts), entries.count == refs.count + 1,
      let freshness = document["freshness"] as? [String: Any],
      Set(freshness.keys) == ["tle_hours", "cloud_hours", "ok"],
      let age = JSON.number(freshness["tle_hours"] ?? NSNull()), age >= 0,
      JSON.number(freshness["cloud_hours"] ?? NSNull()) == 0,
      JSON.boolean(freshness["ok"] ?? NSNull()) == false,
      document["cloud_composite_hour"] as? String == "",
      document["target_data_version"] as? String == Self.targetsSHA,
      refs["targets"]?["sha256"] as? String == Self.targetsSHA
    else { throw InvalidBaseline() }
    var local = ["/manifest.json": manifest]
    var hashes: [String] = []
    for key in Self.artifacts.sorted() {
      let path = "v/\(version)/\(key).json"
      guard let route = entries["/" + path], let ref = refs[key],
        try JSON.data(from: route) == JSON.data(from: ref), let digest = ref["sha256"] as? String
      else { throw InvalidBaseline() }
      let data = try read(route, path: path)
      hashes.append("\"\(key)\":\"\(digest)\"")
      try PlanManifestParser.validate(key: key, data: data)
      guard try !JSONScan.scan(data).duplicateKeys else { throw InvalidBaseline() }
      if Self.empty.contains(key) {
        guard try (JSON.value(from: data) as? [Any])?.isEmpty == true else { throw InvalidBaseline() }
      }
      local["/" + path] = data
    }
    let canonical = Data(("{" + hashes.joined(separator: ",") + "}\n").utf8)
    guard version == "baseline-" + SHA256.hex(of: canonical) else { throw InvalidBaseline() }
    let snapshot = try read(descriptor["snapshot"] as? [String: Any], path: "snapshot.json")
    let state = try Self.object(snapshot, keys: ["manifest", "track", "top5", "top_24h", "status", "savedAt"])
    guard let data = local["/v/\(version)/track.json"],
      let track = try JSON.value(from: data) as? [String: Any],
      let embeddedManifest = state["manifest"] as? [String: Any],
      let embeddedTrack = state["track"] as? [String: Any],
      try JSON.data(from: embeddedManifest) == JSON.data(from: document),
      try JSON.data(from: embeddedTrack) == JSON.data(from: track),
      (state["top5"] as? [Any])?.isEmpty == true,
      (state["top_24h"] as? [Any])?.isEmpty == true,
      state["status"] is NSNull, JSONIntegers.exact(state["savedAt"]) == Int(date.timeIntervalSince1970) * 1000
    else { throw InvalidBaseline() }
    try Self.validateTrack(track, at: date, epoch: epoch, age: age)
    self.snapshot = snapshot
    self.routes = local
  }

  private struct InvalidBaseline: Error {}
}
