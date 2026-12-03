import Foundation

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
public final class ManualClock: OPDClock, @unchecked Sendable {
  private var instant: Date

  public init(_ instant: Date) {
    self.instant = instant
  }

  public func now() -> Date {
    instant
  }

  public func advance(by seconds: TimeInterval) {
    instant.addTimeInterval(seconds)
  }
}
