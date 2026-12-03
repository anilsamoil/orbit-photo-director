import Foundation
import Synchronization
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

enum DiskEvent: Equatable, Sendable {
  case protect(String)
  case bytes(String)
  case beforeRead(String)
  case beforeRename(String)
  case afterRename(String)
  case beforeRemove(String)
}

final class DiskProbe: Sendable {
  private let hook: Mutex<(@Sendable (DiskEvent) throws -> Void)?>

  init() {
    hook = Mutex(nil)
  }

  func set(_ body: (@Sendable (DiskEvent) throws -> Void)?) {
    hook.withLock { $0 = body }
  }

  func emit(_ event: DiskEvent) throws {
    let body = hook.withLock { $0 }
    try body?(event)
  }
}

/// Disk root injected into the plan store. Creation waits until a write is allowed.
public struct DirectoryFileRoot: Sendable {
  public let root: URL
  let probe: DiskProbe
  private let availability: StorageGate

  public init(root: URL, availability: StorageGate = StorageGate(true)) {
    self.root = root
    self.availability = availability
    self.probe = DiskProbe()
  }

  public func protectedStorageAvailable() -> Bool {
    availability.available()
  }

  public func fileURL(_ relative: String) throws -> URL {
    try Self.url(root, relative)
  }

  func write(_ data: Data, to relative: String) throws {
    try requireWritable()
    try FileIO.write(root: root, relative: relative, data: data, probe: probe)
  }

  func read(_ relative: String) throws -> Data {
    try probe.emit(.beforeRead(relative))
    return try FileIO.read(root: root, relative: relative)
  }

  func exists(_ relative: String) -> Bool {
    (try? FileIO.exists(root: root, relative: relative)) ?? false
  }

  func remove(_ relative: String) throws {
    try requireWritable()
    try probe.emit(.beforeRemove(relative))
    try FileIO.remove(root: root, relative: relative)
  }

  func children(_ relative: String) throws -> [String] {
    try FileIO.children(root: root, relative: relative)
  }

  func rename(_ from: String, to: String) throws {
    try requireWritable()
    try FileIO.rename(root: root, from: from, to: to, probe: probe)
  }

  func renameOver(_ from: String, onto: String) throws {
    try requireWritable()
    try FileIO.renameOver(root: root, from: from, to: onto, probe: probe)
  }

  private func requireWritable() throws {
    guard availability.available() else { throw StoreFailure.storageUnavailable }
  }

  private static func url(_ root: URL, _ relative: String) throws -> URL {
    if relative.isEmpty { return root }
    let parts = relative.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard !relative.hasPrefix("/"), parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else {
      throw StoreFailure.io("rejected path")
    }
    return parts.reduce(root) { $0.appendingPathComponent($1) }
  }
}

enum StoreFailure: Error, Equatable {
  case io(String)
  case noPlan
  case missingArtifact
  case corrupt
  case storageUnavailable
}

private enum FileIO {
  static func write(root: URL, relative: String, data: Data, probe: DiskProbe) throws {
    let parts = try components(relative)
    let parent = try openDirectory(root: root, parts: parts.dropLast(), create: true)
    defer { _ = close(parent) }
    let name = parts.last ?? "file"
    let temporary = ".\(UUID().uuidString).tmp"
    let fd = openat(parent, temporary, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, S_IRUSR | S_IWUSR)
    if fd < 0 { throw StoreFailure.io("create") }
    var ok = false
    defer {
      _ = close(fd)
      if !ok { _ = unlinkat(parent, temporary, 0) }
    }
    try protect(fd, relative, probe)
    try probe.emit(.bytes(relative))
    try writeAll(fd, data)
    try probe.emit(.beforeRename(relative))
    guard renameat(parent, temporary, parent, name) == 0 else { throw StoreFailure.io("rename") }
    ok = true
    try probe.emit(.afterRename(relative))
  }

  static func read(root: URL, relative: String) throws -> Data {
    let parts = try components(relative)
    let parent = try openDirectory(root: root, parts: parts.dropLast(), create: false)
    defer { _ = close(parent) }
    let fd = openat(parent, parts.last ?? "", O_RDONLY | O_NOFOLLOW)
    if fd < 0 { throw StoreFailure.io("missing \(relative)") }
    defer { _ = close(fd) }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 65536)
    while true {
      let count = DarwinOrGlibc.read(fd, &buffer, buffer.count)
      if count == 0 { break }
      if count < 0 {
        if errno == EINTR { continue }
        throw StoreFailure.io("read")
      }
      data.append(buffer, count: count)
    }
    return data
  }

  static func exists(root: URL, relative: String) throws -> Bool {
    if relative.isEmpty { return directoryExists(root.path) }
    let parts = try components(relative)
    guard let parent = try? openDirectory(root: root, parts: parts.dropLast(), create: false) else { return false }
    defer { _ = close(parent) }
    return exists(parent, parts.last ?? "")
  }

  static func remove(root: URL, relative: String) throws {
    let parts = try components(relative)
    guard !parts.isEmpty else { return }
    guard let parent = try? openDirectory(root: root, parts: parts.dropLast(), create: false) else { return }
    defer { _ = close(parent) }
    try removeEntry(parent, parts.last ?? "")
  }

  static func children(root: URL, relative: String) throws -> [String] {
    let parts = try components(relative)
    guard let fd = try? openDirectory(root: root, parts: parts[...], create: false) else { return [] }
    let duplicated = dup(fd)
    _ = close(fd)
    guard duplicated >= 0, let dir = fdopendir(duplicated) else {
      if duplicated >= 0 { _ = close(duplicated) }
      return []
    }
    defer { _ = closedir(dir) }
    var names: [String] = []
    while true {
      errno = 0
      guard let entry = readdir(dir) else { break }
      let name = entryName(entry)
      if name == "." || name == ".." || name.hasPrefix(".") { continue }
      names.append(name)
    }
    return names.sorted()
  }

  static func rename(root: URL, from: String, to: String, probe: DiskProbe) throws {
    let sourceParts = try components(from)
    let destParts = try components(to)
    let sourceParent = try openDirectory(root: root, parts: sourceParts.dropLast(), create: false)
    defer { _ = close(sourceParent) }
    let destParent = try openDirectory(root: root, parts: destParts.dropLast(), create: true)
    defer { _ = close(destParent) }
    let destName = destParts.last ?? ""
    try probe.emit(.beforeRename(to))
    if exists(destParent, destName) { throw StoreFailure.io("destination exists") }
    guard renameat(sourceParent, sourceParts.last ?? "", destParent, destName) == 0 else {
      throw StoreFailure.io("rename")
    }
    try probe.emit(.afterRename(to))
  }

  static func renameOver(root: URL, from: String, to: String, probe: DiskProbe) throws {
    let sourceParts = try components(from)
    let destParts = try components(to)
    let sourceParent = try openDirectory(root: root, parts: sourceParts.dropLast(), create: false)
    defer { _ = close(sourceParent) }
    let destParent = try openDirectory(root: root, parts: destParts.dropLast(), create: true)
    defer { _ = close(destParent) }
    try probe.emit(.beforeRename(to))
    guard renameat(sourceParent, sourceParts.last ?? "", destParent, destParts.last ?? "") == 0 else {
      throw StoreFailure.io("rename")
    }
    try probe.emit(.afterRename(to))
  }

  private static func writeAll(_ fd: Int32, _ data: Data) throws {
    try data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return }
      var written = 0
      while written < raw.count {
        let count = DarwinOrGlibc.write(fd, base.advanced(by: written), raw.count - written)
        if count < 0 {
          if errno == EINTR { continue }
          throw StoreFailure.io("write")
        }
        written += count
      }
    }
  }

  private static func protect(_ fd: Int32, _ relative: String, _ probe: DiskProbe) throws {
    try probe.emit(.protect(relative))
    #if os(iOS)
    let setProtectionClass: Int32 = 64
    let completeUntilFirstUnlock: Int32 = 3
    guard fcntl(fd, setProtectionClass, completeUntilFirstUnlock) == 0 else {
      throw StoreFailure.io("protection")
    }
    #else
    _ = fd
    #endif
  }

  private static func openDirectory(root: URL, parts: ArraySlice<String>, create: Bool) throws -> Int32 {
    var fd = try openRoot(root.path, create: create)
    for part in parts {
      var next = openat(fd, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
      if next < 0, errno == ELOOP || isSymlink(fd, part) { throw StoreFailure.io("symlink") }
      if next < 0, create, errno == ENOENT {
        if mkdirat(fd, part, S_IRWXU) == 0 {
          next = openat(fd, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        }
      }
      _ = close(fd)
      if next < 0 { throw StoreFailure.io("path") }
      fd = next
    }
    return fd
  }

  private static func openRoot(_ path: String, create: Bool) throws -> Int32 {
    if let fd = openResolved(path) { return fd }
    guard create else { throw StoreFailure.io("missing root") }
    let parent = (path as NSString).deletingLastPathComponent
    let name = (path as NSString).lastPathComponent
    guard parent != path, !name.isEmpty, name != "/" else { throw StoreFailure.io("root") }
    let parentFD = try openRoot(parent, create: true)
    if mkdirat(parentFD, name, S_IRWXU) != 0, errno != EEXIST {
      _ = close(parentFD)
      throw StoreFailure.io("root")
    }
    let fd = openat(parentFD, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    _ = close(parentFD)
    if fd < 0 { throw StoreFailure.io("symlink") }
    return fd
  }

  private static func openResolved(_ path: String) -> Int32? {
    guard let resolved = realpath(path, nil) else { return nil }
    defer { free(resolved) }
    let fd = open(resolved, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    return fd >= 0 ? fd : nil
  }

  private static func isSymlink(_ parent: Int32, _ name: String) -> Bool {
    var info = stat()
    guard fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { return false }
    return (info.st_mode & S_IFMT) == S_IFLNK
  }

  private static func exists(_ parent: Int32, _ name: String) -> Bool {
    var info = stat()
    return fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0
  }

  private static func directoryExists(_ path: String) -> Bool {
    var info = stat()
    guard lstat(path, &info) == 0 else { return false }
    return (info.st_mode & S_IFMT) == S_IFDIR
  }

  private static func removeEntry(_ parent: Int32, _ name: String) throws {
    var info = stat()
    guard fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { return }
    if (info.st_mode & S_IFMT) == S_IFDIR {
      let fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
      if fd >= 0 {
        let duplicated = dup(fd)
        _ = close(fd)
        if duplicated >= 0, let dir = fdopendir(duplicated) {
          var nested: [String] = []
          while let entry = readdir(dir) {
            let child = entryName(entry)
            if child != "." && child != ".." { nested.append(child) }
          }
          _ = closedir(dir)
          let childFD = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
          if childFD >= 0 {
            for child in nested { try removeEntry(childFD, child) }
            _ = close(childFD)
          }
        }
      }
      _ = unlinkat(parent, name, AT_REMOVEDIR)
    } else {
      _ = unlinkat(parent, name, 0)
    }
  }

  private static func entryName(_ entry: UnsafeMutablePointer<dirent>) -> String {
    let bytes = Mirror(reflecting: entry.pointee.d_name).children.compactMap { $0.value as? CChar }
    return bytes.withUnsafeBufferPointer { buffer in
      guard let base = buffer.baseAddress else { return "" }
      return String(cString: base)
    }
  }

  private static func components(_ relative: String) throws -> [String] {
    let parts = relative.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard !relative.isEmpty, !relative.hasPrefix("/"), parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else {
      throw StoreFailure.io("rejected path")
    }
    return parts
  }
}

private enum DarwinOrGlibc {
  static func read(_ fd: Int32, _ buffer: UnsafeMutableRawPointer, _ count: Int) -> Int {
    #if canImport(Darwin)
    Darwin.read(fd, buffer, count)
    #else
    Glibc.read(fd, buffer, count)
    #endif
  }

  static func write(_ fd: Int32, _ buffer: UnsafeRawPointer, _ count: Int) -> Int {
    #if canImport(Darwin)
    Darwin.write(fd, buffer, count)
    #else
    Glibc.write(fd, buffer, count)
    #endif
  }
}
