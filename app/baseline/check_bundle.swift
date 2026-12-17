import Foundation

@main
struct CheckBundle {
  struct Probe: Decodable {
    let surface: PublicBundle.Surface.RawValue
    let path: String
    let method: String?
    let headers: [String: String]?
    let body: Data?
  }

  struct Answer: Encodable {
    let data: Data
    let mime: String
  }

  struct Result: Encodable {
    let startup: [String: String]
    let snapshot: String
    let reads: [String: String]
    let answers: [Answer?]
  }

  static func main() {
    do {
      let args = CommandLine.arguments
      guard args.count == 6 else { exit(2) }
      let root = URL(fileURLWithPath: args[1], isDirectory: true)
      let routes = try Data(contentsOf: URL(fileURLWithPath: args[2]))
      let input = FileHandle.standardInput.readDataToEndOfFile()
      let probes = try JSONDecoder().decode([Probe].self, from: input)
      let bundle: PublicBundle
      do {
        bundle = try PublicBundle(webRoot: root.appendingPathComponent("dist-ios"),
          nativeRoot: root.appendingPathComponent("dist-ios-native"),
          inventorySHA256: args[3], routes: routes)
      } catch {
        print("rejected")
        exit(1)
      }
      if args[5] == "detach" {
        try FileManager.default.moveItem(at: root.appendingPathComponent("dist-ios"),
          to: root.appendingPathComponent("detached-web"))
        try FileManager.default.moveItem(at: root.appendingPathComponent("dist-ios-native"),
          to: root.appendingPathComponent("detached-native"))
      }
      var reads: [String: String] = [:]
      let answers: [Answer?] = probes.map { probe in
        if let text = bundle.read(path: probe.path) { reads[probe.path] = text }
        guard let surface = PublicBundle.Surface(rawValue: probe.surface),
          let reply = bundle.response(surface, path: probe.path, method: probe.method ?? "GET",
            headers: probe.headers ?? [:], body: probe.body) else { return nil }
        return Answer(data: reply.data, mime: reply.mimeType)
      }
      let result = Result(startup: bundle.startup(), snapshot: bundle.snapshot(), reads: reads, answers: answers)
      try JSONEncoder().encode(result).write(to: URL(fileURLWithPath: args[4]))
      print("verified")
    } catch { exit(2) }
  }
}
