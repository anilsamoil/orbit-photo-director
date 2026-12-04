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
  var id: String
}

enum Admission: Equatable, Sendable {
  case deferred
  case noSession
  case paused(UInt64)
  case backedOff(Date, UInt64)
  case started(AttemptID, UInt64, AccountID, ProfileID, String)
}

enum PlanLimits {
  static let maxArtifacts = 32
  static let maxFileBytes = 8_388_608
  static let encodedBytes = maxArtifacts * maxFileBytes
}

/// The manifest and artifact bytes from one authorized read of the sealed plan file.
public struct PlanPair: Equatable, Sendable {
  public let plan: InstalledPlan
  public let artifacts: [String: Data]
}
