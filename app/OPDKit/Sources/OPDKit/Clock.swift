import Foundation
import Synchronization

/// Time source for plan retention and sync backoff.
public protocol OPDClock: Sendable {
  func now() -> Date
}

/// The process clock. Library code asks for time here.
public struct SystemClock: OPDClock {
  public init() {}

  public func now() -> Date {
    Date()
  }
}

/// A clock tests and hosts can move without waiting.
public final class ManualClock: OPDClock, Sendable {
  private let instant: Mutex<Date>

  public init(_ instant: Date) {
    self.instant = Mutex(instant)
  }

  public func now() -> Date {
    instant.withLock { $0 }
  }

  public func advance(by seconds: TimeInterval) {
    instant.withLock { $0.addTimeInterval(seconds) }
  }
}

/// Live answer for whether protected files can be read or written.
public final class StorageGate: Sendable {
  private let state: Mutex<Bool>

  public init(_ available: Bool = true) {
    state = Mutex(available)
  }

  public func available() -> Bool {
    state.withLock { $0 }
  }

  public func set(_ available: Bool) {
    state.withLock { $0 = available }
  }
}
