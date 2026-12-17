import Foundation

@main
enum CheckPackage {
  static func main() {
    guard CommandLine.arguments.count == 2 else { exit(2) }
    let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    do {
      _ = try PublicBundle(webRoot: root.appendingPathComponent("dist-ios"),
        nativeRoot: root.appendingPathComponent("dist-ios-native"),
        inventorySHA256: PublicBuild.inventorySHA256,
        routes: Data(contentsOf: root.appendingPathComponent("routes.json")))
    } catch {
      exit(1)
    }
  }
}
