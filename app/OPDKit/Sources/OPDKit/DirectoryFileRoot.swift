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
  case syncedFile(String)
  case syncedDirectory(String)
  case beforeDirectorySync(String)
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
final class RootDirectory: Sendable {
  private let opened: Mutex<Int32>

  init() {
    opened = Mutex(-1)
  }

  func fileDescriptor(for path: String, create: Bool) throws -> Int32 {
    let current = opened.withLock { $0 }
    if current >= 0 { return current }
    let fd = try FileIO.openRoot(path, create: create)
    return opened.withLock { current in
      if current >= 0 {
        _ = close(fd)
        return current
      }
      current = fd
      return fd
    }
  }

  deinit {
    let fd = opened.withLock { $0 }
    if fd >= 0 { _ = close(fd) }
  }
}

public struct DirectoryFileRoot: Sendable {
  public let root: URL
  let probe: DiskProbe
  private let availability: StorageGate
  private let directory: RootDirectory

  public init(root: URL, availability: StorageGate = StorageGate(true)) {
    self.root = root
    self.availability = availability
    self.probe = DiskProbe()
    self.directory = RootDirectory()
  }

  func rootDescriptor(create: Bool) throws -> Int32 {
    try directory.fileDescriptor(for: root.path, create: create)
  }

  public func protectedStorageAvailable() -> Bool {
    availability.available()
  }

  public func fileURL(_ relative: String) throws -> URL {
    try Self.url(root, relative)
  }

  func write(_ data: Data, to relative: String, maximumBytes: Int = Int.max) throws {
    try requireWritable()
    try FileIO.write(rootFD: try rootDescriptor(create: true), relative: relative, data: data, probe: probe, maximumBytes: maximumBytes)
  }

  func syncParent(of relative: String) throws {
    try requireWritable()
    let parent = relative.split(separator: "/").dropLast().map(String.init).joined(separator: "/")
    guard !parent.isEmpty else { return }
    try FileIO.syncDirectory(rootFD: try rootDescriptor(create: false), relative: parent, probe: probe)
  }

  func read(_ relative: String, maximumBytes: Int = Int.max) throws -> Data {
    try probe.emit(.beforeRead(relative))
    return try FileIO.read(rootFD: try rootDescriptor(create: false), relative: relative, maximumBytes: maximumBytes)
  }

  func isRegularFile(_ relative: String) throws -> Bool {
    try FileIO.isRegularFile(rootFD: try rootDescriptor(create: false), relative: relative)
  }

  func exists(_ relative: String) throws -> Bool {
    let rootFD: Int32
    do {
      rootFD = try rootDescriptor(create: false)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "missing root" { return false }
      throw error
    }
    return try FileIO.exists(rootFD: rootFD, relative: relative)
  }

  func unlinkRegularFile(_ relative: String) throws {
    try requireWritable()
    try FileIO.unlinkRegular(rootFD: try rootDescriptor(create: false), relative: relative)
  }

  func withLock(_ relative: String, _ body: () throws -> Void) throws {
    try probe.emit(.beforeRead(relative))
    try FileIO.withLock(rootFD: try rootDescriptor(create: true), relative: relative, body: body)
  }

  func directoryIdentity(_ relative: String) -> (device: UInt64, inode: UInt64)? {
    guard let rootFD = try? rootDescriptor(create: false) else { return nil }
    return FileIO.directoryIdentity(rootFD: rootFD, relative: relative)
  }

  func matches(_ relative: String, device: UInt64, inode: UInt64) -> Bool {
    guard let rootFD = try? rootDescriptor(create: false) else { return false }
    return FileIO.matches(rootFD: rootFD, relative: relative, device: device, inode: inode)
  }

  func lockIsBusy(_ relative: String) -> Bool {
    guard let rootFD = try? rootDescriptor(create: false) else { return false }
    return FileIO.lockIsBusy(rootFD: rootFD, relative: relative)
  }

  func pinDirectory(_ relative: String) throws -> PinnedDirectory? {
    guard try exists(relative) else { return nil }
    return try PinnedDirectory(rootFD: rootDescriptor(create: false), relative: relative)
  }

  func removeVerifiedDirectory(_ directory: PinnedDirectory, at relative: String) throws {
    try requireWritable()
    try probe.emit(.beforeRemove(relative))
    try directory.verify(relative)
    try FileIO.removeContents(directory.fd, path: relative, probe: probe)
    try directory.verify(relative)
    try directory.removeEmpty(relative)
  }

  func withFileLock(_ relative: String, _ body: () throws -> Void) throws {
    try FileIO.withFileLock(rootFD: try rootDescriptor(create: true), relative: relative, body: body)
  }

  func writeInPlace(
    _ data: Data,
    to relative: String,
    maximumBytes: Int = Int.max,
    createParents: Bool = true,
    probeWrites: Bool = true
  ) throws {
    try requireWritable()
    try FileIO.writeInPlace(
      rootFD: try rootDescriptor(create: true),
      relative: relative,
      data: data,
      probe: probe,
      maximumBytes: maximumBytes,
      createParents: createParents,
      probeWrites: probeWrites
    )
  }

  func writeNoTruncate(_ data: Data, to relative: String, maximumBytes: Int = Int.max) throws {
    try requireWritable()
    try FileIO.writeNoTruncate(rootFD: try rootDescriptor(create: true), relative: relative, data: data, maximumBytes: maximumBytes)
  }

  func notice(_ relative: String) throws {
    try probe.emit(.beforeRead(relative))
  }

  func openStage(_ relative: String) throws -> HeldWrite {
    try requireWritable()
    return try FileIO.openStage(rootFD: try rootDescriptor(create: true), relative: relative)
  }

  func writeHeld(_ held: HeldWrite, relative: String, data: Data, maximumBytes: Int = Int.max) throws {
    try requireWritable()
    try FileIO.writeHeld(held, relative: relative, data: data, probe: probe, maximumBytes: maximumBytes)
  }

  func heldMatches(_ held: HeldWrite, _ relative: String) -> Bool {
    guard let rootFD = try? rootDescriptor(create: false) else { return false }
    return FileIO.heldMatches(rootFD: rootFD, held: held, relative: relative)
  }

  func remove(_ relative: String) throws {
    try requireWritable()
    try probe.emit(.beforeRemove(relative))
    try FileIO.remove(rootFD: try rootDescriptor(create: false), relative: relative)
  }

  func children(_ relative: String) throws -> [String] {
    try FileIO.children(rootFD: try rootDescriptor(create: false), relative: relative)
  }

  func renameVerified(_ source: PinnedDirectory, from: String, to: String) throws {
    try requireWritable()
    try source.move(from: from, to: to, probe: probe)
  }

  func rename(_ from: String, to: String) throws {
    try requireWritable()
    try FileIO.rename(rootFD: try rootDescriptor(create: true), from: from, to: to, probe: probe)
  }

  func renameOver(_ from: String, onto: String) throws {
    try requireWritable()
    try FileIO.renameOver(rootFD: try rootDescriptor(create: true), from: from, to: onto, probe: probe)
  }

  func unlinkIfMatches(_ relative: String, device: UInt64, inode: UInt64) throws {
    try requireWritable()
    try FileIO.unlinkIfMatches(rootFD: try rootDescriptor(create: false), relative: relative, device: device, inode: inode, probe: probe)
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

final class HeldWrite: @unchecked Sendable {
  let fd: Int32
  let device: UInt64
  let inode: UInt64
  private let lock = NSLock()
  private var isClosed = false

  init(fd: Int32, device: UInt64, inode: UInt64) {
    self.fd = fd
    self.device = device
    self.inode = inode
  }

  func releaseDescriptor() {
    lock.lock()
    defer { lock.unlock() }
    if isClosed { return }
    isClosed = true
    _ = close(fd)
  }

  deinit { releaseDescriptor() }
}

final class RootOpenGate: @unchecked Sendable {
  static let shared = RootOpenGate()
  private let lock = NSLock()
  private var hook: ((String) -> Void)?

  func set(_ hook: ((String) -> Void)?) {
    lock.lock()
    self.hook = hook
    lock.unlock()
  }

  func enter(_ path: String) {
    let current: ((String) -> Void)?
    lock.lock()
    current = hook
    lock.unlock()
    current?(path)
  }
}

enum StoreFailure: Error, Equatable {
  case io(String)
  case corrupt
  case storageUnavailable
}

#if canImport(Glibc)
@_silgen_name("renameat2")
private func renameExclusiveLinux(_ from: Int32, _ source: UnsafePointer<CChar>, _ to: Int32,
                                  _ target: UnsafePointer<CChar>, _ flags: UInt32) -> Int32
#endif

private func moveExclusive(_ from: Int32, _ source: String, _ to: Int32, _ target: String) throws {
  #if canImport(Darwin)
  let result = renameatx_np(from, source, to, target, UInt32(RENAME_EXCL))
  #else
  let result = renameExclusiveLinux(from, source, to, target, 1) // RENAME_NOREPLACE
  #endif
  guard result == 0 else { throw StoreFailure.io("rename") }
}

/// The authorization lock serializes writers. Keep this directory open until the final removal.
final class PinnedDirectory {
  private let rootFD: Int32
  fileprivate let fd: Int32
  let device: UInt64
  let inode: UInt64

  fileprivate init(rootFD: Int32, relative: String) throws {
    self.rootFD = rootFD
    let parts = try FileIO.components(relative)
    let dir = try FileIO.openDirectory(rootFD: rootFD, parts: parts[...], create: false)
    var info = stat()
    guard fstat(dir, &info) == 0 else {
      _ = close(dir)
      throw StoreFailure.corrupt
    }
    fd = dir
    device = UInt64(info.st_dev)
    inode = UInt64(info.st_ino)
  }

  deinit { _ = close(fd) }

  func read(_ name: String, limit: Int = 80) throws -> Data? {
    guard try FileIO.entryExists(fd, name) else { return nil }
    return try FileIO.read(rootFD: fd, relative: name, maximumBytes: limit)
  }

  func mark(_ marker: String, probe: DiskProbe) throws {
    try FileIO.write(rootFD: fd, relative: ".signout", data: Data(marker.utf8), probe: probe, maximumBytes: 80)
  }

  private func check(_ parent: Int32, _ name: String) throws {
    var named = stat()
    guard fstatat(parent, name, &named, AT_SYMLINK_NOFOLLOW) == 0,
      UInt64(named.st_dev) == device, UInt64(named.st_ino) == inode else { throw StoreFailure.corrupt }
  }

  func verify(_ path: String) throws {
    let parts = try FileIO.components(path)
    let parent = try FileIO.openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: false)
    defer { _ = close(parent) }
    try check(parent, parts.last ?? "")
  }

  fileprivate func move(from: String, to: String, probe: DiskProbe) throws {
    let source = try FileIO.components(from)
    let destination = try FileIO.components(to)
    let src = try FileIO.openDirectory(rootFD: rootFD, parts: source.dropLast(), create: false)
    defer { _ = close(src) }
    let dst = try FileIO.openDirectory(rootFD: rootFD, parts: destination.dropLast(), create: true)
    defer { _ = close(dst) }
    let name = source.last ?? ""
    let target = destination.last ?? ""
    try probe.emit(.beforeRename(to))
    try check(src, name)
    try moveExclusive(src, name, dst, target)
    try check(dst, target)
    if fsync(src) != 0 || fsync(dst) != 0 { throw StoreFailure.io("fsync") }
    try probe.emit(.syncedDirectory(to))
    try probe.emit(.afterRename(to))
  }

  fileprivate func removeEmpty(_ path: String) throws {
    let parts = try FileIO.components(path)
    let parent = try FileIO.openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: false)
    defer { _ = close(parent) }
    let name = parts.last ?? ""
    try check(parent, name)
    guard unlinkat(parent, name, AT_REMOVEDIR) == 0, fsync(parent) == 0 else { throw StoreFailure.io("unlink") }
  }
}

private enum FileIO {
  static func write(rootFD: Int32, relative: String, data: Data, probe: DiskProbe, maximumBytes: Int) throws {
    let parts = try components(relative)
    let parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: true)
    defer { _ = close(parent) }
    let name = parts.last ?? "file"
    let temporary = AccountLayout.hiddenTemp()
    let parentPath = parts.dropLast().joined(separator: "/")
    let tempPath = parentPath.isEmpty ? temporary : "\(parentPath)/\(temporary)"
    LiveTemps.shared.claim(tempPath, LiveTemps.writer)
    defer { LiveTemps.shared.release(tempPath, LiveTemps.writer) }
    let fd = openat(parent, temporary, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, S_IRUSR | S_IWUSR)
    if fd < 0 { throw StoreFailure.io(errno == ENOSPC ? "nospc" : errno == EACCES ? "access" : "create") }
    var ok = false
    defer {
      _ = close(fd)
      if !ok { _ = unlinkat(parent, temporary, 0) }
    }
    try protect(fd, relative, probe)
    try probe.emit(.bytes(relative))
    try writeAll(fd, data, maximumBytes: maximumBytes)
    if fsync(fd) != 0 { throw StoreFailure.io(errno == ENOSPC ? "nospc" : "fsync") }
    try probe.emit(.syncedFile(relative))
    try probe.emit(.beforeRename(relative))
    guard renameat(parent, temporary, parent, name) == 0 else { throw StoreFailure.io("rename") }
    try probe.emit(.beforeDirectorySync(relative))
    if fsync(parent) != 0 { throw StoreFailure.io(errnoName(errno, missing: "fsync")) }
    try probe.emit(.syncedDirectory(relative))
    ok = true
    try probe.emit(.afterRename(relative))
  }

  static func writeInPlace(
    rootFD: Int32,
    relative: String,
    data: Data,
    probe: DiskProbe,
    maximumBytes: Int,
    createParents: Bool,
    probeWrites: Bool
  ) throws {
    let parts = try components(relative)
    let parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: createParents)
    defer { _ = close(parent) }
    let name = parts.last ?? "file"
    let fd = openat(parent, name, O_CREAT | O_TRUNC | O_WRONLY | O_NOFOLLOW, S_IRUSR | S_IWUSR)
    if fd < 0 { throw StoreFailure.io(errno == EACCES ? "access" : "create") }
    defer { _ = close(fd) }
    try protect(fd, relative, probe)
    if probeWrites { try probe.emit(.bytes(relative)) }
    try writeAll(fd, data, maximumBytes: maximumBytes)
    if fsync(fd) != 0 { throw StoreFailure.io("fsync") }
    if probeWrites { try probe.emit(.syncedFile(relative)) }
    if fsync(parent) != 0 { throw StoreFailure.io(errnoName(errno, missing: "fsync")) }
  }

  static func openStage(rootFD: Int32, relative: String) throws -> HeldWrite {
    let parts = try components(relative)
    let parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: true)
    defer { _ = close(parent) }
    let name = parts.last ?? "file"
    let fd = openat(parent, name, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, S_IRUSR | S_IWUSR)
    if fd < 0 { throw StoreFailure.io(errno == EACCES ? "access" : "create") }
    var info = stat()
    if fstat(fd, &info) != 0 {
      _ = close(fd)
      _ = unlinkat(parent, name, 0)
      throw StoreFailure.io("create")
    }
    if fsync(parent) != 0 {
      _ = close(fd)
      _ = unlinkat(parent, name, 0)
      throw StoreFailure.io("fsync")
    }
    return HeldWrite(fd: fd, device: UInt64(info.st_dev), inode: UInt64(info.st_ino))
  }

  static func writeHeld(_ held: HeldWrite, relative: String, data: Data, probe: DiskProbe, maximumBytes: Int) throws {
    try protect(held.fd, relative, probe)
    try probe.emit(.bytes(relative))
    try writeAll(held.fd, data, maximumBytes: maximumBytes)
    if fsync(held.fd) != 0 { throw StoreFailure.io("fsync") }
    try probe.emit(.syncedFile(relative))
  }

  static func heldMatches(rootFD: Int32, held: HeldWrite, relative: String) -> Bool {
    guard let parts = try? components(relative) else { return false }
    guard let parent = try? openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: false) else { return false }
    defer { _ = close(parent) }
    var info = stat()
    if fstatat(parent, parts.last ?? "", &info, AT_SYMLINK_NOFOLLOW) != 0 { return false }
    return UInt64(info.st_dev) == held.device && UInt64(info.st_ino) == held.inode
  }

  static func writeNoTruncate(rootFD: Int32, relative: String, data: Data, maximumBytes: Int) throws {
    let parts = try components(relative)
    let parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: true)
    defer { _ = close(parent) }
    let name = parts.last ?? "file"
    let fd = openat(parent, name, O_WRONLY | O_NOFOLLOW)
    if fd < 0 { throw StoreFailure.io(errno == EACCES ? "access" : "create") }
    defer { _ = close(fd) }
    if lseek(fd, 0, SEEK_SET) < 0 { throw StoreFailure.io("write") }
    try writeAll(fd, data, maximumBytes: maximumBytes)
    if fsync(fd) != 0 { throw StoreFailure.io("fsync") }
  }

  static func read(rootFD: Int32, relative: String, maximumBytes: Int) throws -> Data {
    let parts = try components(relative)
    let parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: false)
    defer { _ = close(parent) }
    let fd = openat(parent, parts.last ?? "", O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    if fd < 0 { throw StoreFailure.io(errnoName(errno, missing: "missing \(relative)")) }
    defer { _ = close(fd) }
    var info = stat()
    if fstat(fd, &info) != 0 { throw StoreFailure.io(errnoName(errno, missing: "missing \(relative)")) }
    if (info.st_mode & S_IFMT) != S_IFREG { throw StoreFailure.io("not-regular") }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 65536)
    while data.count <= maximumBytes {
      if data.count == maximumBytes {
        let extra = DarwinOrGlibc.read(fd, &buffer, 1)
        if extra < 0 {
          if errno == EINTR { continue }
          throw StoreFailure.io("read")
        }
        if extra > 0 { throw StoreFailure.io("size") }
        break
      }
      let room = maximumBytes - data.count
      let count = DarwinOrGlibc.read(fd, &buffer, min(buffer.count, room))
      if count == 0 { break }
      if count < 0 {
        if errno == EINTR { continue }
        throw StoreFailure.io("read")
      }
      data.append(buffer, count: count)
    }
    return data
  }

  static func isRegularFile(rootFD: Int32, relative: String) throws -> Bool {
    let parts = try components(relative)
    let parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: false)
    defer { _ = close(parent) }
    var info = stat()
    guard fstatat(parent, parts.last ?? "", &info, AT_SYMLINK_NOFOLLOW) == 0 else { return false }
    return (info.st_mode & S_IFMT) == S_IFREG
  }

  static func exists(rootFD: Int32, relative: String) throws -> Bool {
    if relative.isEmpty { return true }
    let parts = try components(relative)
    let parent: Int32
    do {
      parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: false)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "path" { return false }
      throw error
    }
    defer { _ = close(parent) }
    return try entryExists(parent, parts.last ?? "")
  }

  static func unlinkRegular(rootFD: Int32, relative: String) throws {
    let parts = try components(relative)
    guard !parts.isEmpty else { return }
    let parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: false)
    defer { _ = close(parent) }
    let name = parts.last ?? ""
    var info = stat()
    guard fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { return }
    guard (info.st_mode & S_IFMT) == S_IFREG else { return }
    if unlinkat(parent, name, 0) != 0, errno != ENOENT { throw StoreFailure.io("unlink") }
  }

  static func directoryIdentity(rootFD: Int32, relative: String) -> (device: UInt64, inode: UInt64)? {
    guard let parts = try? components(relative.isEmpty ? "." : relative) else { return nil }
    let fd: Int32
    if relative.isEmpty {
      fd = rootFD
    } else {
      guard let opened = try? openDirectory(rootFD: rootFD, parts: parts[...], create: false) else { return nil }
      fd = opened
    }
    defer { if fd != rootFD { _ = close(fd) } }
    var info = stat()
    guard fstat(fd, &info) == 0 else { return nil }
    return (UInt64(info.st_dev), UInt64(info.st_ino))
  }

  static func matches(rootFD: Int32, relative: String, device: UInt64, inode: UInt64) -> Bool {
    guard let parts = try? components(relative) else { return false }
    guard let parent = try? openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: false) else { return false }
    defer { _ = close(parent) }
    var info = stat()
    guard fstatat(parent, parts.last ?? "", &info, AT_SYMLINK_NOFOLLOW) == 0 else { return false }
    return UInt64(info.st_dev) == device && UInt64(info.st_ino) == inode
  }

  static func withFileLock(rootFD: Int32, relative: String, body: () throws -> Void) throws {
    let parts = try components(relative)
    let parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: true)
    defer { _ = close(parent) }
    let name = parts.last ?? "lock"
    let fd = openat(parent, name, O_CREAT | O_RDWR | O_NOFOLLOW, S_IRUSR | S_IWUSR)
    if fd < 0 { throw StoreFailure.io(errno == EACCES ? "access" : "lock") }
    defer { _ = close(fd) }
    if flock(fd, LOCK_EX) != 0 { throw StoreFailure.io("lock") }
    defer { _ = flock(fd, LOCK_UN) }
    try body()
  }

  static func withLock(rootFD: Int32, relative: String, body: () throws -> Void) throws {
    let parts = try components(relative)
    let fd = try openDirectory(rootFD: rootFD, parts: parts[...], create: true)
    defer { _ = close(fd) }
    if flock(fd, LOCK_EX) != 0 { throw StoreFailure.io("lock") }
    defer { _ = flock(fd, LOCK_UN) }
    try body()
  }

  static func remove(rootFD: Int32, relative: String) throws {
    let parts = try components(relative)
    guard !parts.isEmpty else { return }
    let parent: Int32
    do {
      parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: false)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "path" { return }
      throw error
    }
    defer { _ = close(parent) }
    let name = parts.last ?? ""
    guard try entryExists(parent, name) else { return }
    var info = stat()
    guard fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { throw StoreFailure.corrupt }
    if (info.st_mode & S_IFMT) == S_IFDIR {
      let directory = try PinnedDirectory(rootFD: rootFD, relative: relative)
      try removeContents(directory.fd, path: relative, probe: DiskProbe())
      try directory.removeEmpty(relative)
    } else if unlinkat(parent, name, 0) != 0 { throw StoreFailure.io("unlink") }
  }

  static func children(rootFD: Int32, relative: String) throws -> [String] {
    let parts = try components(relative)
    let fd: Int32
    do {
      fd = try openDirectory(rootFD: rootFD, parts: parts[...], create: false)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "path" { return [] }
      throw error
    }
    let duplicated = dup(fd)
    _ = close(fd)
    guard duplicated >= 0, let dir = fdopendir(duplicated) else {
      if duplicated >= 0 { _ = close(duplicated) }
      throw StoreFailure.io("access")
    }
    defer { _ = closedir(dir) }
    var names: [String] = []
    while true {
      errno = 0
      guard let entry = readdir(dir) else {
        if errno != 0 { throw StoreFailure.io("access") }
        break
      }
      let name = entryName(entry)
      if name == "." || name == ".." { continue }
      if name.hasPrefix("."), !AccountLayout.isHiddenTemp(name) { continue }
      names.append(name)
    }
    return names.sorted()
  }

  static func rename(rootFD: Int32, from: String, to: String, probe: DiskProbe) throws {
    let sourceParts = try components(from)
    let destParts = try components(to)
    let sourceParent = try openDirectory(rootFD: rootFD, parts: sourceParts.dropLast(), create: false)
    defer { _ = close(sourceParent) }
    let destParent = try openDirectory(rootFD: rootFD, parts: destParts.dropLast(), create: true)
    defer { _ = close(destParent) }
    let destName = destParts.last ?? ""
    try probe.emit(.beforeRename(to))
    if try entryExists(destParent, destName) { throw StoreFailure.io("destination exists") }
    guard renameat(sourceParent, sourceParts.last ?? "", destParent, destName) == 0 else {
      throw StoreFailure.io("rename")
    }
    if fsync(sourceParent) != 0 || fsync(destParent) != 0 { throw StoreFailure.io("fsync") }
    try probe.emit(.syncedDirectory(to))
    try probe.emit(.afterRename(to))
  }

  static func renameOver(
    rootFD: Int32,
    from: String,
    to: String,
    probe: DiskProbe,
  ) throws {
    let sourceParts = try components(from)
    let destParts = try components(to)
    let sourceParent = try openDirectory(rootFD: rootFD, parts: sourceParts.dropLast(), create: false)
    defer { _ = close(sourceParent) }
    let destParent = try openDirectory(rootFD: rootFD, parts: destParts.dropLast(), create: true)
    defer { _ = close(destParent) }
    try probe.emit(.beforeRename(to))
    guard renameat(sourceParent, sourceParts.last ?? "", destParent, destParts.last ?? "") == 0 else {
      throw StoreFailure.io("rename")
    }
    try probe.emit(.beforeDirectorySync(to))
    if fsync(sourceParent) != 0 || fsync(destParent) != 0 { throw StoreFailure.io("fsync") }
    try probe.emit(.syncedDirectory(to))
    try probe.emit(.afterRename(to))
  }

  private static func writeAll(_ fd: Int32, _ data: Data, maximumBytes: Int) throws {
    try data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else {
        if data.count > maximumBytes { throw StoreFailure.io("size") }
        return
      }
      var written = 0
      while written < raw.count {
        if written >= maximumBytes { throw StoreFailure.io("size") }
        let room = maximumBytes - written
        let count = DarwinOrGlibc.write(fd, base.advanced(by: written), min(raw.count - written, room))
        if count < 0 {
          if errno == EINTR { continue }
          throw StoreFailure.io(errno == ENOSPC ? "nospc" : "write")
        }
        if count == 0 { throw StoreFailure.io("write") }
        written += count
      }
      if written > maximumBytes { throw StoreFailure.io("size") }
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

  static func openDirectory(rootFD: Int32, parts: ArraySlice<String>, create: Bool) throws -> Int32 {
    var fd = dup(rootFD)
    if fd < 0 { throw StoreFailure.io("root") }
    for part in parts {
      var next = openat(fd, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
      if next < 0, create, errno == ENOENT {
        let created = mkdirat(fd, part, S_IRWXU)
        if created != 0, errno != EEXIST {
          let code = errno
          _ = close(fd)
          throw StoreFailure.io(errnoName(code, missing: "path"))
        }
        if created == 0, fsync(fd) != 0 {
          _ = close(fd)
          throw StoreFailure.io("fsync")
        }
        next = openat(fd, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
      }
      if next < 0 {
        let code = errno
        let link = code == ELOOP || isSymlink(fd, part)
        _ = close(fd)
        if link { throw StoreFailure.io("symlink") }
        throw StoreFailure.io(errnoName(code, missing: "path"))
      }
      _ = close(fd)
      fd = next
    }
    return fd
  }

  static func entryExists(_ parent: Int32, _ name: String) throws -> Bool {
    var info = stat()
    if fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0 { return true }
    if errno == ENOENT { return false }
    throw StoreFailure.io("access")
  }

  static func openRoot(_ path: String, create: Bool) throws -> Int32 {
    let parent = (path as NSString).deletingLastPathComponent
    let name = (path as NSString).lastPathComponent
    if parent == path || name.isEmpty || name == "/" {
      let fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
      if fd >= 0 { return fd }
      throw StoreFailure.io(errnoName(errno, missing: "missing root"))
    }
    let parentFD: Int32
    let openedParent = open(parent, O_RDONLY | O_DIRECTORY)
    if openedParent >= 0 {
      parentFD = openedParent
    } else if create, errno == ENOENT {
      parentFD = try openRoot(parent, create: true)
    } else {
      throw StoreFailure.io(errnoName(errno, missing: create ? "root" : "missing root"))
    }
    var fd = openat(parentFD, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    if fd < 0, create, errno == ENOENT {
      RootOpenGate.shared.enter(path)
      let created = mkdirat(parentFD, name, S_IRWXU)
      if created != 0, errno != EEXIST {
        let code = errno
        _ = close(parentFD)
        throw StoreFailure.io(errnoName(code, missing: "missing root"))
      }
      if created == 0, fsync(parentFD) != 0 {
        _ = close(parentFD)
        throw StoreFailure.io("fsync")
      }
      fd = openat(parentFD, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    }
    _ = close(parentFD)
    if fd < 0 { throw StoreFailure.io(errnoName(errno, missing: "missing root")) }
    return fd
  }

  static func syncDirectory(rootFD: Int32, relative: String, probe: DiskProbe) throws {
    let parts = try components(relative)
    let fd = try openDirectory(rootFD: rootFD, parts: parts[...], create: false)
    defer { _ = close(fd) }
    try probe.emit(.beforeDirectorySync(relative))
    if fsync(fd) != 0 { throw StoreFailure.io(errnoName(errno, missing: "fsync")) }
    try probe.emit(.syncedDirectory(relative))
  }

  static func errnoName(_ code: Int32, missing: String) -> String {
    switch code {
    case ENOENT: return missing
    case EACCES, EPERM: return "access"
    case ELOOP: return "symlink"
    case ENOTDIR: return "notdir"
    case EEXIST: return "exist"
    case EIO: return "io"
    case ENOSPC: return "nospc"
    case EROFS: return "readonly"
    default: return "errno-\(code)"
    }
  }

  private static func isSymlink(_ parent: Int32, _ name: String) -> Bool {
    var info = stat()
    guard fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { return false }
    return (info.st_mode & S_IFMT) == S_IFLNK
  }

  static func lockIsBusy(rootFD: Int32, relative: String) -> Bool {
    guard let parts = try? components(relative) else { return false }
    guard let fd = try? openDirectory(rootFD: rootFD, parts: parts[...], create: false) else { return false }
    defer { _ = close(fd) }
    if flock(fd, LOCK_EX | LOCK_NB) != 0 { return errno == EWOULDBLOCK || errno == EAGAIN }
    _ = flock(fd, LOCK_UN)
    return false
  }

  static func unlinkIfMatches(rootFD: Int32, relative: String, device: UInt64, inode: UInt64, probe: DiskProbe) throws {
    let parts = try components(relative)
    let parent = try openDirectory(rootFD: rootFD, parts: parts.dropLast(), create: false)
    defer { _ = close(parent) }
    let name = parts.last ?? ""
    var observed = stat()
    guard fstatat(parent, name, &observed, AT_SYMLINK_NOFOLLOW) == 0,
      UInt64(observed.st_dev) == device, UInt64(observed.st_ino) == inode else { return }

    // Capture the name in an exclusive, unshared directory before deciding what to unlink.
    let box = ".retiring-\(UUID().uuidString)"
    guard mkdirat(parent, box, S_IRWXU) == 0 else { throw StoreFailure.io("create") }
    defer { _ = unlinkat(parent, box, AT_REMOVEDIR) }
    let fd = openat(parent, box, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK)
    guard fd >= 0 else { throw StoreFailure.io("access") }
    defer { _ = close(fd) }
    try probe.emit(.beforeRemove(relative))
    try moveExclusive(parent, name, fd, "stage")
    var captured = stat()
    guard fstatat(fd, "stage", &captured, AT_SYMLINK_NOFOLLOW) == 0,
      UInt64(captured.st_dev) == device, UInt64(captured.st_ino) == inode else {
      try moveExclusive(fd, "stage", parent, name)
      return
    }
    guard unlinkat(fd, "stage", 0) == 0 else { throw StoreFailure.io("unlink") }
  }

  static func removeContents(_ parent: Int32, path: String, probe: DiskProbe) throws {
    let duplicate = dup(parent)
    guard duplicate >= 0, let listing = fdopendir(duplicate) else {
      if duplicate >= 0 { _ = close(duplicate) }
      throw StoreFailure.io("access")
    }
    defer { _ = closedir(listing) }
    var children: [(String, stat)] = []
    while true {
      errno = 0
      guard let entry = readdir(listing) else {
        if errno != 0 { throw StoreFailure.io("read") }
        break
      }
      let name = entryName(entry)
      if name == "." || name == ".." { continue }
      var info = stat()
      guard fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0,
        info.st_ino == entry.pointee.d_ino else { throw StoreFailure.corrupt }
      children.append((name, info))
    }
    for (name, expected) in children {
      let child = "\(path)/\(name)"
      try probe.emit(.beforeRemove(child))
      let directory = (expected.st_mode & S_IFMT) == S_IFDIR
      if directory {
        let fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { throw StoreFailure.corrupt }
        defer { _ = close(fd) }
        var opened = stat()
        guard fstat(fd, &opened) == 0, opened.st_ino == expected.st_ino, opened.st_dev == expected.st_dev else {
          throw StoreFailure.corrupt
        }
        try removeContents(fd, path: child, probe: probe)
      }
      var named = stat()
      guard fstatat(parent, name, &named, AT_SYMLINK_NOFOLLOW) == 0,
        named.st_ino == expected.st_ino, named.st_dev == expected.st_dev else { throw StoreFailure.corrupt }
      guard unlinkat(parent, name, directory ? AT_REMOVEDIR : 0) == 0 else { throw StoreFailure.io("unlink") }
    }
  }

  private static func entryName(_ entry: UnsafeMutablePointer<dirent>) -> String {
    let bytes = Mirror(reflecting: entry.pointee.d_name).children.compactMap { $0.value as? CChar }
    return bytes.withUnsafeBufferPointer { buffer in
      guard let base = buffer.baseAddress else { return "" }
      return String(cString: base)
    }
  }

  static func components(_ relative: String) throws -> [String] {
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
