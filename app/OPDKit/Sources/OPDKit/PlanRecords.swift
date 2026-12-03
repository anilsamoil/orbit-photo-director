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

enum ProfileWrite: Equatable, Sendable {
  case document(Data)
  case removed
}

struct VerifiedInstall: Equatable, Sendable {
  var version: PlanVersion
  var generatedAt: String
  var tleEpoch: String
  var manifestBytes: Data
  var artifactSHA256: [String: String]
  var profileID: ProfileID
  var profileRemoved: Bool
  var profileBytes: Data?
}

enum CommitEffect: Equatable, Sendable {
  case installed(PlanVersion)
  case unchanged(PlanVersion)
  case rejected(PlanRejection)
  case staleActivation
}
