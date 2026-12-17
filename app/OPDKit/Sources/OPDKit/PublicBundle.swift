import Foundation

/// One immutable signed-out document. The host supplies the independently trusted
/// inventory digest and its bundled copy of the frontend route catalogue.
public struct PublicBundle: Sendable {
  public enum Surface: String, Sendable {
    case navigation, resource, request
  }

  public struct Reply: Sendable {
    public let data: Data
    public let mimeType: String
  }

  private let baseline: PublicBaseline
  private let assets: [String: Reply]
  private let snapshotText: String
  private let reservedPaths: Set<String>

  public init(webRoot: URL, nativeRoot: URL, inventorySHA256: String, routes: Data) throws {
    guard webRoot.isFileURL, nativeRoot.isFileURL else { throw InvalidBundle() }
    reservedPaths = try Self.validateRoutes(routes)
    let native = DirectoryFileRoot(root: nativeRoot)
    let web = DirectoryFileRoot(root: webRoot)
    let pins = try Self.index(native, "inventory.json", inventorySHA256, ["schema", "assets", "baseline"])
    guard let assetPin = pins["assets"] as? String, let planPin = pins["baseline"] as? String else {
      throw InvalidBundle()
    }
    let index = try Self.index(native, "assets.json", assetPin, ["schema", "files"])
    guard let refs = index["files"] as? [[String: Any]] else { throw InvalidBundle() }
    assets = try Self.loadAssets(refs, web)
    var nativePaths = ["inventory.json", "assets.json", "baseline/index.json"]
    let plan = try native.read("baseline/index.json", maximumBytes: PlanLimits.maxFileBytes)
    let planFields = try JSONScan.scan(plan)
    guard planFields.rootIntegers["schema"] == "1", planFields.counts.count == 7 else { throw InvalidBundle() }
    baseline = try PublicBaseline(index: plan, sha256: planPin) { path in
      nativePaths.append("baseline/" + path)
      let bytes = try native.read("baseline/" + path, maximumBytes: PlanLimits.maxFileBytes)
      if path == "manifest.json" || path == "snapshot.json" {
        let fields = try JSONScan.scan(bytes)
        guard fields.counts.count == 5,
          path != "snapshot.json" || fields.rootIntegers["savedAt"] != nil else { throw InvalidBundle() }
      }
      return bytes
    }
    guard let text = String(data: baseline.snapshot, encoding: .utf8) else { throw InvalidBundle() }
    snapshotText = text
    try Self.checkContents(nativeRoot, nativePaths)
  }

  public func startup() -> [String: String] {
    ["kind": "public", "snapshotVersion": baseline.version]
  }

  public func snapshot() -> String { snapshotText }

  /// The current bridge reads UTF-8 plan and label JSON. Binary assets and
  /// recovery probes use the typed local responder below.
  public func read(path: String) -> String? {
    guard let reply = response(.request, path: path), reply.mimeType == "application/json" else { return nil }
    return String(data: reply.data, encoding: .utf8)
  }

  public func response(_ surface: Surface, path: String, method: String = "GET",
                       headers: [String: String] = [:], body: Data? = nil) -> Reply? {
    guard method == "GET", headers.isEmpty, body == nil,
      path.utf8.allSatisfy({ (33...126).contains($0) }), path.hasPrefix("/") else { return nil }
    let parts = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
    let name = String(parts[0])
    let query = parts.count == 2 ? parts[1] : nil
    if surface == .navigation {
      guard !reservedPaths.contains(name), name == "/" || Self.profile(name.dropFirst()),
        Self.valid(query, shell: true, selector: name == "/") else { return nil }
      return assets["/index.html"]
    }
    if surface == .request, let plan = baseline.response(path: path) {
      return Reply(data: plan, mimeType: "application/json")
    }
    guard let item = assets[name], name != "/index.html" else { return nil }
    if surface == .request && (name.hasPrefix("/fonts/") || name.hasSuffix(".txt")) { return nil }
    if query != nil {
      guard item.mimeType == "text/javascript", Self.valid(query, shell: false, selector: false) else { return nil }
    }
    return item
  }

  private static func profile(_ value: Substring) -> Bool {
    value.wholeMatch(of: #/[a-zA-Z0-9_-]{1,64}/#) != nil
  }

  private static func valid(_ query: Substring?, shell: Bool, selector: Bool) -> Bool {
    guard let query else { return true }
    var seen = Set<Substring>()
    for field in query.split(separator: "&", omittingEmptySubsequences: false) {
      let pair = field.split(separator: "=", omittingEmptySubsequences: false)
      guard pair.count == 2, seen.insert(pair[0]).inserted else { return false }
      switch pair[0] {
      case "map-probe" where !shell, "map-retry":
        guard pair[1].wholeMatch(of: #/[0-9]{1,20}/#) != nil else { return false }
      case "map-chunk" where shell && pair[1] == "1": break
      case "u" where selector && profile(pair[1]): break
      default: return false
      }
    }
    return true
  }

  private static func index(_ root: DirectoryFileRoot, _ path: String, _ pin: String,
                            _ keys: Set<String>) throws -> [String: Any] {
    let data = try root.read(path, maximumBytes: PlanLimits.maxFileBytes)
    guard SHA256.hex(of: data) == pin else { throw InvalidBundle() }
    let fields = try JSONScan.scan(data)
    guard !fields.duplicateFields, fields.rootIntegers["schema"] == "1",
      let object = try JSON.value(from: data) as? [String: Any], Set(object.keys) == keys,
      fields.counts.count == ((object["files"] as? [Any])?.count ?? 0) else { throw InvalidBundle() }
    return object
  }

  private static func loadAssets(_ rows: [[String: Any]], _ web: DirectoryFileRoot) throws -> [String: Reply] {
    var result: [String: Reply] = [:]
    var seen = Set<String>()
    var required = Set(["index.html", "index", "public-worker", "style", "glyph", "label-catalog", "label-catalog-towns"])
    var paths: [String] = []
    for row in rows {
      guard row.count == 3, let file = row["path"] as? String, file.utf8.allSatisfy({ (32...126).contains($0) }),
        seen.insert(file.lowercased()).inserted,
        let count = JSONIntegers.exact(row["bytes"]), count > 0, count <= PlanLimits.maxFileBytes,
        let digest = row["sha256"] as? String else { throw InvalidBundle() }
      let mime: String
      switch file {
      case "index.html":
        required.remove(file)
        mime = "text/html"
      case "ne_110m_coastline.geojson": mime = "application/geo+json"
      case "glyphs/SOURCE.txt", "fonts/COPYING.txt", "fonts/FONTLOG.txt", "fonts/OFL-1.1.txt": mime = "text/plain"
      default:
        if let match = file.wholeMatch(of: #/assets/(label-catalog(?:-towns)?)-[A-Za-z0-9_-]+\.json/#) {
          guard required.remove(String(match.1)) != nil else { throw InvalidBundle() }
          mime = "application/json"
        } else if file.wholeMatch(of: #/assets/[a-zA-Z0-9][a-zA-Z0-9_.-]*\.m?js/#) != nil {
          if let role = file.wholeMatch(of: #/assets/(index|public-worker)-[a-zA-Z0-9_-]+\.m?js/#) {
            required.remove(String(role.1))
          }
          mime = "text/javascript"
        } else if file.wholeMatch(of: #/assets/[a-zA-Z0-9][a-zA-Z0-9_.-]*\.css/#) != nil {
          required.remove("style")
          mime = "text/css"
        } else if file.wholeMatch(of: #/glyphs/[a-zA-Z0-9](?:[a-zA-Z0-9 -]*[a-zA-Z0-9-])?/[0-9]+-[0-9]+\.pbf/#) != nil {
          required.remove("glyph")
          mime = "application/x-protobuf"
        } else if file.wholeMatch(of: #/fonts/[a-zA-Z0-9][a-zA-Z0-9_-]*\.woff2/#) != nil {
          mime = "font/woff2"
        } else { throw InvalidBundle() }
      }
      let bytes = try web.read(file, maximumBytes: count)
      guard bytes.count == count, SHA256.hex(of: bytes) == digest else { throw InvalidBundle() }
      let path = "/" + file.replacingOccurrences(of: " ", with: "%20")
      result[path] = Reply(data: bytes, mimeType: mime)
      paths.append(file)
    }
    guard required.isEmpty else { throw InvalidBundle() }
    try checkContents(web.root, paths)
    return result
  }

  private static func checkContents(_ root: URL, _ paths: [String]) throws {
    var expected: [String: Set<String>] = [:]
    for file in paths {
      var parent = ""
      for part in file.split(separator: "/") {
        expected[parent, default: []].insert(String(part))
        parent += part + "/"
      }
    }
    for (parent, files) in expected {
      let actual = try FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent(parent).path)
      guard actual.count == files.count, Set(actual) == files else { throw InvalidBundle() }
    }
  }

  private static func validateRoutes(_ data: Data) throws -> Set<String> {
    guard try !JSONScan.scan(data).duplicateFields, let object = try JSON.value(from: data) as? [String: Any],
      let rows = object["routes"] as? [[String: Any]] else { throw InvalidBundle() }
    var expected: [String: (String, [String])] = [
      "/__opd_probe": ("probe", ["_probe"]),
      "/manifest.json": ("plan", []), "/v/:version/*": ("plan", []),
      "/assets/*": ("bundled", []), "/ne_110m_coastline.geojson": ("bundled", []),
      "/glyphs/:fontstack/:range": ("bundled", []),
      "/assets/*.js": ("bundled", ["map-probe", "map-retry"]),
      "/assets/*.mjs": ("bundled", ["map-probe", "map-retry"]),
      "/": ("navigation", ["u", "map-chunk", "map-retry"]),
      "/:profile": ("navigation", ["map-chunk", "map-retry"]),
    ]
    let supported = Set(expected.keys)
    for row in rows {
      guard let path = row["path"] as? String, supported.contains(path) else { continue }
      guard let (kind, query) = expected.removeValue(forKey: path),
        row["class"] as? String == kind, row["methods"] as? [String] == ["GET"],
        row["query"] as? [String] == query, row["headers"] as? [String] == [],
        row["body"] as? String == "none" else { throw InvalidBundle() }
    }
    guard expected.isEmpty else { throw InvalidBundle() }
    return Set(rows.compactMap { $0["path"] as? String }).subtracting(["/"])
  }

  private struct InvalidBundle: Error {}
}
