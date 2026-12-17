import CryptoKit
import Foundation

/// Read-only map assets pinned in the native build, separate from public web routes.
public struct BundledMap: Sendable {
  private static let labelsFile = "natural-earth-lines-labels.geojson"
  private let labels: String
  private let gateway: BaselineTileGateway

  public init?(directory: URL, pins: [String: String]?) {
    let day = BaselineTileGateway.Layer.day.rawValue + ".mbtiles"
    let night = BaselineTileGateway.Layer.night.rawValue + ".mbtiles"
    let names: Set<String> = [day, night, Self.labelsFile]
    let vector = directory.appendingPathComponent(Self.labelsFile)
    guard directory.isFileURL, let pins, Set(pins.keys) == names,
          let dayHash = pins[day], let nightHash = pins[night],
          let root = try? directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
          root.isDirectory == true, root.isSymbolicLink == false,
          let contents = try? FileManager.default.contentsOfDirectory(atPath: directory.path),
          Set(contents) == names,
          let flags = try? vector.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
          flags.isRegularFile == true, flags.isSymbolicLink == false,
          let bytes = try? Data(contentsOf: vector),
          CryptoKit.SHA256.hash(data: bytes).map({ String(format: "%02x", $0) }).joined() == pins[Self.labelsFile],
          let labels = String(data: bytes, encoding: .utf8),
          let gateway = try? BaselineTileGateway(directory: directory, daySHA256: dayHash, nightSHA256: nightHash)
    else { return nil }
    self.gateway = gateway
    self.labels = labels
  }

  public func asset(path: String) async -> String? {
    if path == Self.labelsFile { return labels }
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 4, let layer = BaselineTileGateway.Layer(rawValue: String(parts[0])),
          let z = Int(parts[1]), z <= 5, let x = Int(parts[2]), let y = Int(parts[3].dropLast(4)),
          path == "\(layer.rawValue)/\(z)/\(x)/\(y).png",
          let address = TileXYZ(z: z, x: x, y: y),
          let bytes = try? await gateway.exact(layer, at: address)
    else { return nil }
    return bytes.base64EncodedString()
  }
}
