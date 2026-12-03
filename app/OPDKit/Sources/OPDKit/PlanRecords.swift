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

struct DocumentRef: Equatable, Sendable {
  var generation: String
  var sha256: String
}

struct PublishedRecord: Equatable, Sendable {
  var generation: String
  var previous: String?
  var manifestSHA256: String
  var version: PlanVersion
  var profiles: [String: DocumentRef]
}

struct StoredAuthorization: Equatable, Sendable {
  var revision: String
  var grants: [String: String]
  var versionFloor: PlanVersion?

  static let empty = StoredAuthorization(revision: "", grants: [:], versionFloor: nil)
}

/// The grant revision and profile set that authorized a download.
public struct AccountAuthorization: Sendable, Equatable {
  public var revision: String
  public var profileIDs: [ProfileID]

  public init(revision: String, profileIDs: [ProfileID]) {
    self.revision = revision
    self.profileIDs = profileIDs
  }
}
