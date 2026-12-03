import Foundation

/// Disk root injected into the plan store. One store owns one root.
public struct DirectoryFileRoot: Sendable {
  public let root: URL
  /// False before the first unlock, when protected files cannot be read or written.
  public let protectedStorageAvailable: Bool

  public init(root: URL, protectedStorageAvailable: Bool = true) throws {
    self.root = root
    self.protectedStorageAvailable = protectedStorageAvailable
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  }

  public func fileURL(_ relative: String) throws -> URL {
    if relative.isEmpty { return root }
    let parts = relative.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard !relative.hasPrefix("/"), parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else {
      throw StoreFailure.io("rejected path")
    }
    return parts.reduce(root) { $0.appendingPathComponent($1) }
  }

  func write(_ data: Data, to relative: String) throws {
    let destination = try fileURL(relative)
    try FileManager.default.createDirectory(
      at: destination.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    protect(destination.deletingLastPathComponent())
    try data.write(to: destination, options: .atomic)
    protect(destination)
  }

  func read(_ relative: String) throws -> Data {
    let url = try fileURL(relative)
    guard FileManager.default.fileExists(atPath: url.path) else { throw StoreFailure.io("missing \(relative)") }
    return try Data(contentsOf: url)
  }

  func exists(_ relative: String) -> Bool {
    guard let url = try? fileURL(relative) else { return false }
    return FileManager.default.fileExists(atPath: url.path)
  }

  func remove(_ relative: String) throws {
    guard let url = try? fileURL(relative), FileManager.default.fileExists(atPath: url.path) else { return }
    try FileManager.default.removeItem(at: url)
  }

  func children(_ relative: String) throws -> [String] {
    let url = try fileURL(relative)
    var directory = ObjCBool(false)
    guard FileManager.default.fileExists(atPath: url.path, isDirectory: &directory), directory.boolValue else {
      return []
    }
    return try FileManager.default.contentsOfDirectory(atPath: url.path).filter { !$0.hasPrefix(".") }.sorted()
  }

  func rename(_ from: String, to: String) throws {
    let source = try fileURL(from)
    let destination = try fileURL(to)
    try FileManager.default.createDirectory(
      at: destination.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    guard !FileManager.default.fileExists(atPath: destination.path) else {
      throw StoreFailure.io("destination exists")
    }
    try FileManager.default.moveItem(at: source, to: destination)
    protect(destination)
  }

  private func protect(_ url: URL) {
    #if os(iOS)
    try? FileManager.default.setAttributes(
      [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
      ofItemAtPath: url.path
    )
    #endif
  }
}

enum StoreFailure: Error, Equatable {
  case io(String)
  case noPlan
  case missingArtifact
  case corrupt
}
