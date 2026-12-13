import Foundation

/// What asked sync to run. The host calls one of these. The engine does not schedule itself.
public enum SyncTrigger: String, Sendable, Equatable {
  case foreground
  case connectivity
  case timer
  case backgroundRefresh
}

/// Result of one sync attempt. `activation` is the session the attempt was admitted under.
public enum SyncOutcome: Sendable, Equatable {
  case installed(PlanVersion, activation: UInt64)
  case unchanged(PlanVersion, activation: UInt64)
  case rejected(reason: String, updateNeeded: Bool, activation: UInt64)
  case backedOff(until: Date, activation: UInt64)
  case deferredStorage
  case discardedStaleActivation(activation: UInt64)
  case pausedUnauthorized(activation: UInt64)
  case noActiveSession
}

public enum PlanTransportError: Error, Equatable, Sendable {
  case unauthorized
  case unavailable
  case notFound
  case unreadable
}

/// Manifest, artifact bytes, and the account's own profile document.
public protocol PlanTransport: Sendable {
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
    switch try await store.admitSync() {
    case .deferred:
      return .deferredStorage
    case .noSession:
      return .noActiveSession
    case .paused(let token):
      return .pausedUnauthorized(activation: token)
    case .backedOff(let until, let token):
      return .backedOff(until: until, activation: token)
    case .started(let attempt, let token, let account, let profile, let revision):
      return try await run(attempt, token: token, account: account, profile: profile, revision: revision, stopAfter: stopAfter)
    }
  }

  private func run(
    _ attempt: AttemptID,
    token: UInt64,
    account: AccountID,
    profile: ProfileID,
    revision: String,
    stopAfter: InstallStep?
  ) async throws -> SyncOutcome {
    var artifactKey = ""
    var phase = Phase.manifest
    do {
      let manifestBytes = try await transport.manifest(for: account)
      if stopAfter == .manifest { throw InstallInterruption() }
      let manifest = try PlanManifestParser.parse(manifestBytes)
      if manifest.artifacts.count > PlanLimits.maxArtifacts
        || manifest.artifacts.contains(where: { $0.byteCount > PlanLimits.maxFileBytes })
      {
        return try await rejected(
          PlanRejection.unreadable("unreadable-manifest"),
          attempt: attempt,
          activation: token,
          account: account
        )
      }
      let poolOwners = manifest.artifacts.compactMap { PlanManifestParser.privatePoolOwner($0.key) }
      guard poolOwners.allSatisfy({ $0 == profile.rawValue }) else {
        throw PlanRejection(reason: "private-profile", updateNeeded: true, backsOff: false)
      }
      func stillAdmitted() async throws -> Bool {
        try await store.admitsPrivateRead(attempt, activation: token, account: account, profile: profile, revision: revision)
      }
      var artifacts: [String: Data] = [:]
      phase = .artifact
      let selected = manifest.artifacts.filter { artifact in
        guard let owner = PlanManifestParser.profileOwner(artifact.key) else { return true }
        return owner == profile.rawValue
      }
      for artifact in selected {
        if !poolOwners.isEmpty, try await !stillAdmitted() {
          return try await finish(.staleActivation, attempt: attempt, activation: token, account: account)
        }
        artifactKey = artifact.key
        artifacts[artifact.path] = try await transport.artifact(for: account, path: artifact.path)
        if stopAfter == .artifact(artifact.path) { throw InstallInterruption() }
      }
      if !poolOwners.isEmpty, try await !stillAdmitted() {
        return try await finish(.staleActivation, attempt: attempt, activation: token, account: account)
      }
      phase = .profile
      let profileBody: Data
      do {
        profileBody = try await transport.profileState(for: account, profile: profile)
      } catch PlanTransportError.notFound {
        return try await rejected(
          PlanRejection(reason: "ambiguous-profile", updateNeeded: false, backsOff: true),
          attempt: attempt,
          activation: token,
          account: account
        )
      }
      if stopAfter == .profile { throw InstallInterruption() }
      let effect = try await store.publish(
        attempt: attempt,
        activation: token,
        account: account,
        profile: profile,
        revision: revision,
        manifestBytes: manifestBytes,
        artifacts: artifacts,
        profileBody: profileBody
      )
      return try await finish(effect, attempt: attempt, activation: token, account: account)
    } catch is InstallInterruption {
      throw InstallInterruption()
    } catch let rejection as PlanRejection {
      await store.discardAttempt(account: account, attempt: attempt)
      return try await rejected(rejection, attempt: attempt, activation: token, account: account)
    } catch let error as PlanTransportError {
      await store.discardAttempt(account: account, attempt: attempt)
      return try await transportFailure(error, attempt: attempt, activation: token, account: account, phase: phase, artifactKey: artifactKey)
    } catch {
      await store.discardAttempt(account: account, attempt: attempt)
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
      return .installed(version, activation: activation)
    case .unchanged(let version):
      return .unchanged(version, activation: activation)
    case .supersededCommit:
      await store.discardAttempt(account: account, attempt: attempt)
      return .rejected(reason: "stale-revision", updateNeeded: true, activation: activation)
    case .staleActivation:
      await store.discardAttempt(account: account, attempt: attempt)
      return .discardedStaleActivation(activation: activation)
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
    if write == .superseded { return .discardedStaleActivation(activation: activation) }
    return .rejected(reason: redactedReason(rejection.reason), updateNeeded: rejection.updateNeeded, activation: activation)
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
      return write == .superseded
        ? .discardedStaleActivation(activation: activation)
        : .pausedUnauthorized(activation: activation)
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
