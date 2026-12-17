import Foundation
import ImageIO
@testable import OPDKit
import SQLite3
import Testing

struct BaselineTileGatewayTests {
  typealias Gateway = BaselineTileGateway

  @Test("Reject invalid XYZ before any pack can be queried")
  func coordinates() {
    for (z, x, y) in [(Int.min, 0, 0), (-1, 0, 0), (31, 0, 0), (Int.max, 0, 0), (0, 0, 1),
                      (1, 2, 0), (2, -1, 0), (2, 0, -1), (30, Int.max, 0), (30, 0, 1 << 30)] {
      #expect(TileXYZ(z: z, x: x, y: y) == nil)
    }
    #expect(TileXYZ(z: 0, x: 0, y: 0) != nil)
    #expect(TileXYZ(z: 30, x: (1 << 30) - 1, y: (1 << 30) - 1) != nil)
  }

  @Test("Read both XYZ hemispheres without changing the read-only databases")
  func geography() async throws {
    let pack = try Fixture()
    let a = try png(0.1), b = try png(0.3), c = try png(0.6), d = try png(0.9)
    let gateway = try pack.make(day: [(3, 1, 5, a), (3, 1, 2, b)], night: [(3, 1, 5, c), (3, 1, 2, d)])
    let north = try #require(TileXYZ(z: 3, x: 1, y: 2))
    let south = try #require(TileXYZ(z: 3, x: 1, y: 5))
    let pair = try #require(try await gateway.paired(at: north))
    #expect(pair.isExact && pair.source == north && pair.requested == north)
    #expect(pair.bytes.day == a && pair.bytes.night == c)
    #expect(pair.crop == CGRect(x: 0, y: 0, width: 256, height: 256))
    #expect(try await gateway.exact(.day, at: south) == b)
    #expect(try await gateway.exact(.night, at: south) == d)
    #expect(try await gateway.exact(.day, at: north) == a)
    #expect(gateway.dayAttribution == "Day credit")
    #expect(gateway.nightAttribution == "Night credit")
    #expect(try pack.pins() == pack.expected)
    #expect(try FileManager.default.contentsOfDirectory(atPath: pack.url.path).count == 2)
  }

  @Test("The deepest common parent wins even when each layer has a nearer tile")
  func sparsePair() async throws {
    let pack = try Fixture()
    let a = try png(0.1), b = try png(0.3), c = try png(0.6), d = try png(0.9)
    let gateway = try pack.make(day: [(5, 7, 21, a), (3, 1, 5, b), (0, 0, 0, a)],
                                night: [(4, 3, 10, c), (3, 1, 5, d), (0, 0, 0, c)])
    let tile = try #require(TileXYZ(z: 5, x: 7, y: 10))
    #expect(try await gateway.exact(.night, at: tile) == nil)
    let night = try #require(try await gateway.nearest(.night, to: tile))
    #expect(night.source == TileXYZ(z: 4, x: 3, y: 5))
    #expect(night.bytes == c)
    #expect(night.crop == CGRect(x: 128, y: 0, width: 128, height: 128))
    let pair = try #require(try await gateway.paired(at: tile))
    #expect(!pair.isExact && pair.source == TileXYZ(z: 3, x: 1, y: 2))
    #expect(pair.requested == tile && pair.bytes.day == b && pair.bytes.night == d)
    #expect(pair.crop == CGRect(x: 192, y: 128, width: 64, height: 64))
    #expect(try await gateway.exact(.day, at: tile) == a)
    #expect(try await gateway.exact(.night, at: tile) == nil)
  }

  @Test("Deep overzoom keeps fractional source pixels, and never fabricates an exact hit")
  func overzoom() async throws {
    let pack = try Fixture()
    let gateway = try pack.make(day: [(0, 0, 0, try png(0.2))], night: [(0, 0, 0, try png(0.8))])
    let tile = try #require(TileXYZ(z: 30, x: (1 << 30) - 1, y: 0))
    #expect(try await gateway.exact(.night, at: tile) == nil)
    let pair = try #require(try await gateway.paired(at: tile))
    #expect(pair.source == TileXYZ(z: 0, x: 0, y: 0))
    #expect(pair.crop.maxX == 256 && pair.crop.minY == 0)
    #expect(pair.crop.width == 256.0 / Double(1 << 30) && pair.crop.height == pair.crop.width)
  }

  @Test("Do not pair different footprints or substitute a missing layer")
  func noSharedParent() async throws {
    let pack = try Fixture()
    let gateway = try pack.make(day: [(3, 1, 5, try png(0.2))], night: [(3, 2, 5, try png(0.8))])
    let tile = try #require(TileXYZ(z: 3, x: 1, y: 2))
    #expect(try await gateway.paired(at: tile) == nil)
    #expect(try await gateway.nearest(.night, to: tile) == nil)
    #expect(try await gateway.nearest(.day, to: tile)?.isExact == true)
  }

  @Test("Refuse altered bytes, mismatched roles, missing credits and inverted row metadata")
  func invalidPack() throws {
    let pack = try Fixture()
    _ = try pack.make(day: [], night: [])
    #expect(throws: Gateway.Failure.invalidPack) {
      try Gateway(directory: pack.url, daySHA256: pack.expected[0], nightSHA256: pack.expected[0])
    }
    for metadata in [("name", "black-marble-2016-baseline"), ("scheme", "xyz"), ("attribution", " ")] {
      let other = try Fixture()
      #expect(throws: Gateway.Failure.invalidPack) {
        try other.make(day: [], night: [], overriding: metadata)
      }
    }
  }

  @Test("A link to identical database bytes is not a bundled database")
  func linkedFile() throws {
    let pack = try Fixture()
    _ = try pack.make(day: [], night: [])
    let file = pack.url.appendingPathComponent("blue-marble-baseline.mbtiles")
    let original = pack.url.appendingPathComponent("other.mbtiles")
    try FileManager.default.moveItem(at: file, to: original)
    try FileManager.default.createSymbolicLink(at: file, withDestinationURL: original)
    #expect(throws: Gateway.Failure.invalidPack) {
      try Gateway(directory: pack.url, daySHA256: pack.expected[0], nightSHA256: pack.expected[1])
    }
  }

  @Test("A corrupt or wrong-sized PNG is an error even with a parent available")
  func invalidTile() async throws {
    let tile = try #require(TileXYZ(z: 1, x: 0, y: 0))
    for bad in [Data([1, 2]), try png(0.4, size: 1)] {
      let pack = try Fixture()
      let valid = try png(0.7)
      let gateway = try pack.make(day: [(0, 0, 0, valid), (1, 0, 1, bad)], night: [(0, 0, 0, valid)])
      await #expect(throws: Gateway.Failure.invalidTile) { try await gateway.paired(at: tile) }
    }
  }
}

private func png(_ shade: Double, size: Int = 256) throws -> Data {
  let context = try #require(CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
                                      bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(),
                                      bitmapInfo: CGImageAlphaInfo.none.rawValue))
  context.setFillColor(gray: shade, alpha: 1)
  context.fill(CGRect(x: 0, y: 0, width: size, height: size))
  let data = NSMutableData()
  let output = try #require(CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil))
  CGImageDestinationAddImage(output, try #require(context.makeImage()), nil)
  try #require(CGImageDestinationFinalize(output))
  return data as Data
}

/// Each fixture row uses the raw on-disk TMS row. No production transformation is reused.
private final class Fixture {
  typealias Row = (Int, Int, Int, Data)
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("tile fixture #\(UUID().uuidString)")
  let names = ["blue-marble-baseline", "black-marble-2016-baseline"]
  var expected = [String]()

  init() throws { try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false) }
  deinit { try? FileManager.default.removeItem(at: url) }

  func pins() throws -> [String] {
    try names.map { SHA256.hex(of: try Data(contentsOf: url.appendingPathComponent($0 + ".mbtiles"))) }
  }

  func make(day: [Row], night: [Row], overriding: (String, String)? = nil) throws -> BaselineTileGateway {
    for (index, name) in names.enumerated() {
      let path = url.appendingPathComponent(name + ".mbtiles").path
      var db: OpaquePointer?
      try #require(sqlite3_open(path, &db) == SQLITE_OK)
      defer { sqlite3_close(db) }
      func exec(_ sql: String) throws { try #require(sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK) }
      let credit = index == 0 ? "Day credit" : "Night credit"
      try exec("""
        CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);
        INSERT INTO metadata VALUES ('name','\(name)'),('attribution','\(credit)'),
          ('scheme','tms'),('format','png'),('minzoom','0'),('maxzoom','5');
        """)
      if index == 0, let (key, value) = overriding {
        try exec("UPDATE metadata SET value='\(value)' WHERE name='\(key)'")
      }
      for (z, x, row, data) in index == 0 ? day : night {
        let hex = data.map { String(format: "%02x", $0) }.joined()
        try exec("INSERT INTO tiles VALUES (\(z),\(x),\(row), X'\(hex)')")
      }
    }
    expected = try pins()
    return try BaselineTileGateway(directory: url, daySHA256: expected[0], nightSHA256: expected[1])
  }
}

extension BaselineTileGatewayTests {
  @Test("The optional map returns exact base64 PNG and original UTF-8 labels through canonical paths only")
  func mapAssets() async throws {
    let pack = try Fixture()
    let day = try png(0.2), night = try png(0.7)
    _ = try pack.make(day: [(5, 12, 30, day), (0, 0, 0, day)], night: [(5, 12, 30, night)])
    let labels = #"{"name":"Åland"}"#
    let pins = try pack.addLabels(Data(labels.utf8))
    let map = try #require(BundledMap(directory: pack.url, pins: pins))
    #expect(await map.asset(path: "natural-earth-lines-labels.geojson") == labels)
    #expect(await map.asset(path: "blue-marble-baseline/5/12/1.png") == day.base64EncodedString())
    #expect(await map.asset(path: "black-marble-2016-baseline/5/12/1.png") == night.base64EncodedString())
    #expect(await map.asset(path: "blue-marble-baseline/0/0/0.png") == day.base64EncodedString())
    for path in ["", "maps/natural-earth-lines-labels.geojson", "/natural-earth-lines-labels.geojson",
                 "natural-earth-lines-labels.geojson?x", "blue-marble-baseline.mbtiles",
                 "/blue-marble-baseline/5/12/1.png", "blue-marble-baseline//5/12/1.png",
                 "blue-marble-baseline/5/12/1.png/", "other/5/12/1.png"] {
      #expect(await map.asset(path: path) == nil)
    }
    for suffix in ["1/0/0.png", "05/12/1.png", "5/012/1.png", "5/12/01.png", "5/12/+1.png",
                   "5/12/1.jpg", "5/12/1.png?x", "5/12/1.png#x", "5/12/1.PNG", "5/12/1",
                   "6/12/1.png", "5/32/1.png", "5/12/-1.png", "5/12/32.png", "../0/0.png"] {
      #expect(await map.asset(path: "blue-marble-baseline/" + suffix) == nil)
    }
  }

  @Test("Missing pins, unexpected files or an unverified layer disable the entire map")
  func mapPins() throws {
    let pack = try Fixture()
    _ = try pack.make(day: [], night: [])
    let pins = try pack.addLabels(Data("{}".utf8))
    #expect(BundledMap(directory: pack.url, pins: nil) == nil)
    #expect(BundledMap(directory: pack.url, pins: pins) != nil)
    for key in pins.keys {
      var changed = pins
      changed[key] = String(repeating: "f", count: 64)
      #expect(BundledMap(directory: pack.url, pins: changed) == nil)
      changed[key] = nil
      #expect(BundledMap(directory: pack.url, pins: changed) == nil)
    }
    let invalid = try pack.addLabels(Data([0xff, 0x80]))
    #expect(BundledMap(directory: pack.url, pins: invalid) == nil)
    _ = try pack.addLabels(Data("{}".utf8))
    try Data().write(to: pack.url.appendingPathComponent("source.png"))
    #expect(BundledMap(directory: pack.url, pins: pins) == nil)
  }
}

private extension Fixture {
  func addLabels(_ bytes: Data) throws -> [String: String] {
    let name = "natural-earth-lines-labels.geojson"
    try bytes.write(to: url.appendingPathComponent(name))
    return [names[0] + ".mbtiles": expected[0], names[1] + ".mbtiles": expected[1],
            name: SHA256.hex(of: bytes)]
  }
}
