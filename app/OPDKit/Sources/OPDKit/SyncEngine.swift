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

/// Grant-filtered manifest, artifact bytes, and the selected profile's targets.
public protocol PlanTransport: Sendable {
  func manifest(for account: AccountID) async throws -> Data
  func artifact(for account: AccountID, path: String) async throws -> Data
  func profileState(for account: AccountID, profile: ProfileID) async throws -> Data
}

/// Downloads one account's plan into staging and publishes it only while that activation is still current.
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

    let staging = try await store.beginStaging(account: account)
    var artifactKey = ""
    var phase = Phase.manifest
    do {
      let manifestBytes = try await transport.manifest(for: account)
      try await store.stageManifest(account: account, staging: staging, bytes: manifestBytes)
      try interrupt(stopAfter, .manifest)
      let manifest = try PlanManifestParser.parse(manifestBytes)
      phase = .artifact
      for artifact in manifest.artifacts {
        artifactKey = artifact.key
        let bytes = try await transport.artifact(for: account, path: artifact.path)
        try await store.stageArtifact(account: account, staging: staging, artifact: artifact, bytes: bytes)
        try interrupt(stopAfter, .artifact(artifact.path))
      }
      phase = .profile
      let profileWrite: ProfileWrite
      do {
        let body = try await transport.profileState(for: account, profile: profile)
        profileWrite = .document(try ProfileDocumentParser.parse(body).bytes)
      } catch PlanTransportError.notFound {
        profileWrite = .removed
      }
      try await store.stageProfile(account: account, staging: staging, profile: profile, write: profileWrite)
      try interrupt(stopAfter, .profile)
      let verified = try await store.verifyStaging(account: account, staging: staging, profile: profile)
      try interrupt(stopAfter, .verify)
      try await store.sealStaging(account: account, staging: staging, verified: verified)
      try interrupt(stopAfter, .seal)
      let effect = try await store.commitStaging(account: account, staging: staging, activation: session.token)
      try interrupt(stopAfter, .commit)
      if case .installed = effect {
      try await store.retain(account: account)
    }
    try interrupt(stopAfter, .retain)
    return try await outcome(effect, account: account)
    } catch is InstallInterruption {
      throw InstallInterruption()
    } catch let rejection as PlanRejection {
      try? await store.discardStaging(account: account, staging: staging)
      try? await store.record(rejection, account: account)
      if rejection.backsOff { _ = try? await store.noteFailure(account: account) }
      return .rejected(reason: rejection.reason, updateNeeded: rejection.updateNeeded)
    } catch let error as PlanTransportError {
      try? await store.discardStaging(account: account, staging: staging)
      return try await transportFailure(error, account: account, phase: phase, artifactKey: artifactKey)
    } catch {
      try? await store.discardStaging(account: account, staging: staging)
      throw error
    }
  }

  private func outcome(_ effect: CommitEffect, account: AccountID) async throws -> SyncOutcome {
    switch effect {
    case .installed(let version):
      return .installed(version)
    case .unchanged(let version):
      return .unchanged(version)
    case .staleActivation:
      return .discardedStaleActivation
    case .rejected(let rejection):
      if rejection.backsOff { _ = try await store.noteFailure(account: account) }
      return .rejected(reason: rejection.reason, updateNeeded: rejection.updateNeeded)
    }
  }

  private func transportFailure(
    _ error: PlanTransportError,
    account: AccountID,
    phase: Phase,
    artifactKey: String
  ) async throws -> SyncOutcome {
    switch (phase, error) {
    case (_, .unauthorized):
      try await store.pauseUnauthorized(account: account)
      return .pausedUnauthorized
    case (.profile, .unavailable):
      let rejection = PlanRejection(reason: "profile-unavailable", updateNeeded: false, backsOff: true)
      try await store.record(rejection, account: account)
      _ = try await store.noteFailure(account: account)
      return .rejected(reason: rejection.reason, updateNeeded: false)
    case (.profile, .unreadable):
      let rejection = PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
      try await store.record(rejection, account: account)
      _ = try await store.noteFailure(account: account)
      return .rejected(reason: rejection.reason, updateNeeded: true)
    case (.artifact, .notFound), (.artifact, .unreadable):
      let rejection = PlanRejection.unreadable("unreadable-artifact:\(artifactKey)")
      try await store.record(rejection, account: account)
      _ = try await store.noteFailure(account: account)
      return .rejected(reason: rejection.reason, updateNeeded: true)
    case (.manifest, .notFound), (.manifest, .unreadable), (.artifact, .unavailable), (.manifest, .unavailable),
      (.profile, .notFound):
      let reason = error == .unavailable ? "transport-unavailable" : "unreadable-manifest"
      let updateNeeded = error != .unavailable
      let rejection = PlanRejection(reason: reason, updateNeeded: updateNeeded, backsOff: true)
      try await store.record(rejection, account: account)
      _ = try await store.noteFailure(account: account)
      return .rejected(reason: reason, updateNeeded: updateNeeded)
    }
  }

  private func interrupt(_ requested: InstallStep?, _ completed: InstallStep) throws {
    if requested == completed { throw InstallInterruption() }
  }

  private enum Phase {
    case manifest
    case artifact
    case profile
  }
}
