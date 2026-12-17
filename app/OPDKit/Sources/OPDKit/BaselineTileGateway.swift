import CryptoKit
import Foundation
import ImageIO
import SQLite3

/// A validated address in the same XYZ domain as the host tile catalogue.
public struct TileXYZ: Sendable, Hashable {
  public let z: Int
  public let x: Int
  public let y: Int

  public init?(z: Int, x: Int, y: Int) {
    guard (0...30).contains(z), (0..<(1 << z)).contains(x), (0..<(1 << z)).contains(y) else { return nil }
    self.z = z
    self.x = x
    self.y = y
  }
}

/// Read only the two immutable, bundled W-40 rasters. No URL routing or network fallback.
public actor BaselineTileGateway {
  public enum Layer: String, Sendable {
    case day = "blue-marble-baseline"
    case night = "black-marble-2016-baseline"
  }

  public struct Pair: Sendable {
    public let day: Data
    public let night: Data
  }

  public struct Match<Bytes: Sendable>: Sendable {
    public let requested: TileXYZ
    public let source: TileXYZ
    public let bytes: Bytes

    public var isExact: Bool { requested == source }

    /// Top-left coordinates in the source PNG. Keep fractional pixels for deep overzoom.
    public var crop: CGRect {
      let divisions = 1 << (requested.z - source.z)
      let size = 256.0 / Double(divisions)
      return CGRect(x: Double(requested.x % divisions) * size, y: Double(requested.y % divisions) * size,
                    width: size, height: size)
    }
  }

  public enum Failure: Error {
    case invalidPack, unreadableDatabase, invalidTile
  }

  fileprivate static let maximumZoom = 5
  private let day: Raster
  private let night: Raster
  public nonisolated let dayAttribution: String
  public nonisolated let nightAttribution: String

  /// Supply trusted output hashes from the reviewed pack lock, independently of these files.
  public init(directory: URL, daySHA256: String, nightSHA256: String) throws {
    // Apple aliases /var to /private/var. Canonicalize only the caller's root,
    // keeping SQLite's no-follow requirement on the individual database files.
    guard directory.isFileURL, let path = realpath(directory.path, nil) else { throw Failure.invalidPack }
    defer { free(path) }
    let root = URL(fileURLWithPath: String(cString: path), isDirectory: true)
    let day = try Raster(directory: root, layer: .day, pin: daySHA256)
    let night = try Raster(directory: root, layer: .night, pin: nightSHA256)
    self.day = day
    self.night = night
    dayAttribution = day.attribution
    nightAttribution = night.attribution
  }

  /// An exact miss lets the caller try the next source before requesting a parent.
  public func exact(_ layer: Layer, at tile: TileXYZ) throws -> Data? {
    guard tile.z <= Self.maximumZoom else { return nil }
    return try (layer == .day ? day : night).read(tile)
  }

  /// Use for a single layer such as Night Lights. Cache raw bytes under source only.
  public func nearest(_ layer: Layer, to requested: TileXYZ) throws -> Match<Data>? {
    try search(requested) { try exact(layer, at: $0) }
  }

  /// The ISS composer must crop both inputs from the same geographic footprint.
  public func paired(at requested: TileXYZ) throws -> Match<Pair>? {
    try search(requested) { tile in
      guard let day = try exact(.day, at: tile), let night = try exact(.night, at: tile) else { return nil }
      return Pair(day: day, night: night)
    }
  }

  private func search<T: Sendable>(_ request: TileXYZ, read: (TileXYZ) throws -> T?) throws -> Match<T>? {
    for z in stride(from: min(Self.maximumZoom, request.z), through: 0, by: -1) {
      let shift = request.z - z
      if let tile = TileXYZ(z: z, x: request.x >> shift, y: request.y >> shift), let bytes = try read(tile) {
        return Match(requested: request, source: tile, bytes: bytes)
      }
    }
    return nil
  }
}

private final class Raster {
  typealias Failure = BaselineTileGateway.Failure

  let attribution: String
  private let db: OpaquePointer
  private let lookup: OpaquePointer

  init(directory: URL, layer: BaselineTileGateway.Layer, pin: String) throws {
    let url = directory.appendingPathComponent(layer.rawValue + ".mbtiles")
    let properties = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
    guard properties.isRegularFile == true, properties.isSymbolicLink == false else { throw Failure.invalidPack }
    let file = try Data(contentsOf: url, options: .mappedIfSafe)
    let digest = CryptoKit.SHA256.hash(data: file).map { String(format: "%02x", $0) }.joined()
    guard digest == pin else { throw Failure.invalidPack }

    let flags = SQLITE_OPEN_READONLY | SQLITE_OPEN_URI | SQLITE_OPEN_NOFOLLOW
    let uri = URL(fileURLWithPath: url.path).absoluteString + "?mode=ro&immutable=1"
    var connection: OpaquePointer?
    guard sqlite3_open_v2(uri, &connection, flags, nil) == SQLITE_OK, let connection else {
      sqlite3_close(connection)
      throw Failure.unreadableDatabase
    }
    do {
      attribution = try Self.credit(connection, name: layer.rawValue)
      let sql = "SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?"
      var statement: OpaquePointer?
      guard sqlite3_prepare_v2(connection, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
        throw Failure.unreadableDatabase
      }
      db = connection
      lookup = statement
    } catch {
      sqlite3_close(connection)
      throw error
    }
  }

  deinit {
    sqlite3_finalize(lookup)
    sqlite3_close(db)
  }

  private static func credit(_ db: OpaquePointer, name: String) throws -> String {
    var query: OpaquePointer?
    guard sqlite3_prepare_v2(db, "SELECT name, value FROM metadata", -1, &query, nil) == SQLITE_OK,
          let query else { throw Failure.unreadableDatabase }
    defer { sqlite3_finalize(query) }
    var fields: [String: String] = [:]
    while true {
      let status = sqlite3_step(query)
      if status == SQLITE_DONE { break }
      guard status == SQLITE_ROW, let key = sqlite3_column_text(query, 0),
            let value = sqlite3_column_text(query, 1),
            fields.updateValue(String(cString: value), forKey: String(cString: key)) == nil
      else { throw Failure.invalidPack }
    }
    guard fields["name"] == name, fields["scheme"] == "tms", fields["format"] == "png",
          fields["minzoom"] == "0", fields["maxzoom"] == String(BaselineTileGateway.maximumZoom),
          let credit = fields["attribution"], !credit.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { throw Failure.invalidPack }
    return credit
  }

  func read(_ tile: TileXYZ) throws -> Data? {
    // This is the only XYZ-to-TMS conversion. Everything above SQLite uses XYZ.
    let row = (1 << tile.z) - 1 - tile.y
    defer { sqlite3_reset(lookup) }
    guard sqlite3_bind_int(lookup, 1, Int32(tile.z)) == SQLITE_OK,
          sqlite3_bind_int(lookup, 2, Int32(tile.x)) == SQLITE_OK,
          sqlite3_bind_int(lookup, 3, Int32(row)) == SQLITE_OK else { throw Failure.unreadableDatabase }
    let status = sqlite3_step(lookup)
    if status == SQLITE_DONE { return nil }
    guard status == SQLITE_ROW else { throw Failure.unreadableDatabase }
    guard sqlite3_column_type(lookup, 0) == SQLITE_BLOB, let bytes = sqlite3_column_blob(lookup, 0) else {
      throw Failure.invalidTile
    }
    let data = Data(bytes: bytes, count: Int(sqlite3_column_bytes(lookup, 0)))
    guard sqlite3_step(lookup) == SQLITE_DONE,
          let source = CGImageSourceCreateWithData(data as CFData, nil),
          CGImageSourceGetType(source) as String? == "public.png", CGImageSourceGetCount(source) == 1,
          CGImageSourceGetStatus(source) == .statusComplete,
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
          image.width == 256, image.height == 256 else { throw Failure.invalidTile }
    return data
  }
}
