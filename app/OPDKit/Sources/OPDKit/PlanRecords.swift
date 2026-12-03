import Foundation

/// The last plan problem recorded for an account. The active plan is unchanged.
public struct PlanDiagnostic: Equatable, Sendable {
  public let accountID: AccountID
  public let reason: String
  public let updateNeeded: Bool
  public let recordedAt: Date
}

/// A verified installed plan. Artifact bytes match `artifactSHA256`.
public struct InstalledPlan: Equatable, Sendable {
  public let version: PlanVersion
  public let generatedAt: String
  public let tleEpoch: String
  public let artifactSHA256: [String: String]
  public let manifestBytes: Data
}

/// What the active account and selected profile may show.
public struct ServingSnapshot: Equatable, Sendable {
  public let activation: UInt64
  public let accountID: AccountID
  public let profileID: ProfileID
  public let plan: InstalledPlan
  public let profile: ProfileAvailability
}

/// Profile targets installed with the current plan.
public enum ProfileAvailability: Equatable, Sendable {
  case document(ValidatedProfileDocument)
  case removed
  case notInstalled
}

enum InstallStep: Equatable, Sendable {
  case manifest
  case artifact(String)
  case profile
  case verify
  case seal
  case commit
  case retain
}

struct InstallInterruption: Error, Equatable {}

enum ProfileDownload: Equatable, Sendable {
  case body(Data)
  case notFound
  case confirmedAbsent
}

enum CommitEffect: Equatable, Sendable {
  case installed(PlanVersion)
  case unchanged(PlanVersion)
  case rejected(PlanRejection)
  case staleActivation
}

enum AttemptWrite: Equatable, Sendable {
  case applied
  case superseded
}

struct AttemptID: Equatable, Sendable {
  var raw: UInt64
  var generation: String
}

enum Admission: Equatable, Sendable {
  case deferred
  case noSession
  case paused(UInt64)
  case backedOff(Date, UInt64)
  case started(AttemptID, UInt64, AccountID, ProfileID)
}

enum PlanLimits {
  static let maxArtifacts = 32
  static let maxFileBytes = 8_388_608
  static let encodedBytes = maxArtifacts * maxFileBytes
}

/// One verified plan. The manifest and artifact bytes come from the same snapshot.
public struct PlanSnapshotHandle: Equatable, Sendable {
  public let plan: InstalledPlan
  public let profile: ProfileAvailability
  private let artifacts: [String: Data]

  init(plan: InstalledPlan, profile: ProfileAvailability, artifacts: [String: Data]) {
    self.plan = plan
    self.profile = profile
    self.artifacts = artifacts
  }

  public func artifact(named key: String) throws -> Data {
    guard let data = artifacts[key] else { throw StoreFailure.missingArtifact }
    return data
  }
}
