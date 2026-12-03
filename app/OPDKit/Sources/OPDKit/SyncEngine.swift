import Foundation

/// What asked sync to run. The host calls one of these. The engine does not schedule itself.
public enum SyncTrigger: String, Sendable, Equatable {
  case foreground
  case connectivity
  case timer
  case backgroundRefresh
}

/// Result of one sync attempt for the active account.
public enum SyncOutcome: Sendable, Equatable {
  case installed(PlanVersion)
  case unchanged(PlanVersion)
  case rejected(reason: String, updateNeeded: Bool)
  case backedOff(until: Date)
  case deferredStorage
  case discardedStaleActivation
  case pausedUnauthorized
  case noActiveSession
}

public enum PlanTransportError: Error, Equatable, Sendable {
  case unauthorized
  case unavailable
  case notFound
  case unreadable
}

/// Grant-filtered manifest, artifact bytes, profile targets, and the authorization that allowed them.
public protocol PlanTransport: Sendable {
  func authorization(for account: AccountID) async throws -> AccountAuthorization
  func manifest(for account: AccountID) async throws -> Data
  func artifact(for account: AccountID, path: String) async throws -> Data
  func profileState(for account: AccountID, profile: ProfileID) async throws -> Data
}

/// Downloads one account attempt and asks the store to admit the result.
public actor SyncEngine {
  private let store: PlanStore
  private let transport: any PlanTransport

  public init(store: PlanStore, transport: any PlanTransport) {
    self.store = store
    self.transport = transport
  }

  public func sync(_ trigger: SyncTrigger) async throws -> SyncOutcome {
    try await perform(trigger, stopAfter: nil)
  }

  func perform(_ trigger: SyncTrigger, stopAfter: InstallStep?) async throws -> SyncOutcome {
    switch trigger {
    case .foreground, .connectivity, .timer, .backgroundRefresh:
      break
    }
    if await !store.storageAvailable() { return .deferredStorage }
    let session = try await store.activation()
    guard let account = session.accountID, let profile = session.profileID else { return .noActiveSession }
    if await store.isPaused(account: account) { return .pausedUnauthorized }
    if let until = try await store.backoffUntil(account: account), await store.now() < until {
      return .backedOff(until: until)
    }
    let attempt: AttemptID
    do {
      attempt = try await store.beginAttempt(account: account, activation: session.token)
    } catch {
      return .discardedStaleActivation
    }
    var artifactKey = ""
    var phase = Phase.manifest
    do {
      let started = try await transport.authorization(for: account)
      let manifestBytes = try await transport.manifest(for: account)
      if stopAfter == .manifest { throw InstallInterruption() }
      let manifest = try PlanManifestParser.parse(manifestBytes)
      var artifacts: [String: Data] = [:]
      phase = .artifact
      for artifact in manifest.artifacts {
        artifactKey = artifact.key
        artifacts[artifact.path] = try await transport.artifact(for: account, path: artifact.path)
        if stopAfter == .artifact(artifact.path) { throw InstallInterruption() }
      }
      phase = .profile
      let download: ProfileDownload
      if started.profileIDs.contains(profile) {
        do {
          download = .body(try await transport.profileState(for: account, profile: profile))
        } catch PlanTransportError.notFound {
          download = .notFound
        }
      } else {
        download = .confirmedAbsent
      }
      if stopAfter == .profile { throw InstallInterruption() }
      let finished = try await transport.authorization(for: account)
      let effect = try await store.commitDownload(
        attempt: attempt,
        activation: session.token,
        account: account,
        profile: profile,
        manifestBytes: manifestBytes,
        artifacts: artifacts,
        download: download,
        grantsAtStart: started,
        grantsAtEnd: finished,
        haltAt: stopAfter
      )
      return try await finish(effect, attempt: attempt, activation: session.token, account: account)
    } catch is InstallInterruption {
      throw InstallInterruption()
    } catch let rejection as PlanRejection {
      try? await store.discardStaging(account: account, attempt: attempt)
      return try await rejected(rejection, attempt: attempt, activation: session.token, account: account)
    } catch let error as PlanTransportError {
      try? await store.discardStaging(account: account, attempt: attempt)
      return try await transportFailure(
        error,
        attempt: attempt,
        activation: session.token,
        account: account,
        phase: phase,
        artifactKey: artifactKey
      )
    } catch {
      try? await store.discardStaging(account: account, attempt: attempt)
      throw error
    }
  }

  private func finish(
    _ effect: CommitEffect,
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID
  ) async throws -> SyncOutcome {
    switch effect {
    case .installed(let version):
      return .installed(version)
    case .unchanged(let version):
      return .unchanged(version)
    case .staleActivation:
      return .discardedStaleActivation
    case .rejected(let rejection):
      return try await rejected(rejection, attempt: attempt, activation: activation, account: account)
    }
  }

  private func rejected(
    _ rejection: PlanRejection,
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID
  ) async throws -> SyncOutcome {
    let write = try await store.failAttempt(attempt, activation, account, rejection)
    if write == .superseded { return .discardedStaleActivation }
    return .rejected(reason: rejection.reason, updateNeeded: rejection.updateNeeded)
  }

  private func transportFailure(
    _ error: PlanTransportError,
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID,
    phase: Phase,
    artifactKey: String
  ) async throws -> SyncOutcome {
    switch (phase, error) {
    case (_, .unauthorized):
      let write = try await store.pauseAttempt(attempt, activation, account)
      return write == .superseded ? .discardedStaleActivation : .pausedUnauthorized
    case (.profile, .unavailable):
      return try await rejected(
        PlanRejection(reason: "profile-unavailable", updateNeeded: false, backsOff: true),
        attempt: attempt,
        activation: activation,
        account: account
      )
    case (.profile, .unreadable):
      return try await rejected(
        PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true),
        attempt: attempt,
        activation: activation,
        account: account
      )
    case (.artifact, .notFound), (.artifact, .unreadable):
      return try await rejected(
        PlanRejection.unreadable("unreadable-artifact:\(artifactKey)"),
        attempt: attempt,
        activation: activation,
        account: account
      )
    case (.manifest, .notFound), (.manifest, .unreadable), (.artifact, .unavailable), (.manifest, .unavailable),
      (.profile, .notFound):
      let reason = error == .unavailable ? "transport-unavailable" : "unreadable-manifest"
      return try await rejected(
        PlanRejection(reason: reason, updateNeeded: error != .unavailable, backsOff: true),
        attempt: attempt,
        activation: activation,
        account: account
      )
    }
  }

  private enum Phase {
    case manifest
    case artifact
    case profile
  }
}
