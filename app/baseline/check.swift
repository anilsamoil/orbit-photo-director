import Foundation

@main
struct CheckPublicReader {
  static func main() {
    do {
      try check()
    } catch {
      print("public baseline rejected")
      exit(1)
    }
  }

  private static func check() throws {
    let args = CommandLine.arguments
    guard args.count == 3 else { throw Failure() }
    let root = URL(fileURLWithPath: args[1], isDirectory: true)
    func load(_ path: String) throws -> Data { try Data(contentsOf: root.appendingPathComponent(path)) }
    let index = try load("index.json")
    let baseline = try PublicBaseline(index: index, sha256: args[2], load: load)
    guard try baseline.snapshot == load("snapshot.json"),
      try baseline.response(path: "/manifest.json") == load("manifest.json")
    else { throw Failure() }
    for name in ["passes", "top5", "top_24h", "track", "targets"] {
      let path = "v/\(baseline.version)/\(name).json"
      guard try baseline.response(path: "/" + path) == load(path) else { throw Failure() }
    }
    for path in ["/api/browser/session", "/snapshot.json", "/index.json", "/manifest.json?account=1",
                 "/v/old/track.json", "/v/\(baseline.version)/status.json"] {
      guard baseline.response(path: path) == nil else { throw Failure() }
    }
    print("public snapshot and six exact routes passed")
  }
  struct Failure: Error {}
}
