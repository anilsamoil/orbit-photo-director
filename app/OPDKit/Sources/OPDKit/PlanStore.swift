import Foundation

/// Installed plans for each account: the current generation, the previous one, and one older one.
public actor PlanStore {
  private let files: DirectoryFileRoot
  private let clock: any OPDClock
  private let keptGenerations = 3
  private var didReconcile = false

  public init(root: DirectoryFileRoot, clock: any OPDClock) {
    files = root
    self.clock = clock
  }

  public func storageAvailable() -> Bool {
    files.protectedStorageAvailable
  }

  public func now() -> Date {
    clock.now()
  }

  public func activation() throws -> Activation {
    try reconcileIfNeeded()
    guard files.exists(AccountLayout.session) else { return .signedOut }
    let object = try jsonObject(AccountLayout.session)
    guard let token = JSON.integer(object["token"] ?? NSNull()), token >= 0 else { return .signedOut }
    let account = (object["account"] as? String).flatMap(AccountID.init)
    let profile = (object["profile"] as? String).flatMap(ProfileID.init)
    guard (account == nil) == (profile == nil) else { return .signedOut }
    return Activation(token: UInt64(token), accountID: account, profileID: profile)
  }

  /// Starts a new activation. A late sync still holding the previous token cannot publish.
  @discardableResult
  public func setActiveSession(account: AccountID, profile: ProfileID) throws -> Activation {
    try reconcileIfNeeded()
    let next = try activation().token &+ 1
    let token = next == 0 ? 1 : next
    let session = Activation(token: token, accountID: account, profileID: profile)
    try writeJSON(["token": Int(token), "account": account.rawValue, "profile": profile.rawValue], AccountLayout.session)
    try files.remove(AccountLayout.pause(account))
    try files.remove(AccountLayout.backoff(account))
    return session
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    try reconcileIfNeeded()
    let next = try activation().token &+ 1
    let token = next == 0 ? 1 : next
    try writeJSON(["token": Int(token), "account": NSNull(), "profile": NSNull()], AccountLayout.session)
    return Activation(token: token, accountID: nil, profileID: nil)
  }

  public func installedPlan(for account: AccountID) throws -> InstalledPlan? {
    try reconcileIfNeeded()
    guard let generation = try slots(account).first else { return nil }
    guard let verified = try? inspect(account: account, directory: AccountLayout.generation(account, generation), profile: nil, requireSeal: true) else {
      return nil
    }
    return InstalledPlan(
      version: verified.version,
      generatedAt: verified.generatedAt,
      tleEpoch: verified.tleEpoch,
      artifactSHA256: verified.artifactSHA256,
      manifestBytes: verified.manifestBytes
    )
  }

  public func retainedVersions(for account: AccountID) throws -> [PlanVersion] {
    try reconcileIfNeeded()
    return try slots(account).compactMap { generation in
      try? inspect(
        account: account,
        directory: AccountLayout.generation(account, generation),
        profile: nil,
        requireSeal: true
      ).version
    }
  }

  public func profile(account: AccountID, profile: ProfileID) throws -> ProfileAvailability {
    try reconcileIfNeeded()
    guard let generation = try slots(account).first else { return .notInstalled }
    return try profileAvailability(account: account, generation: generation, profile: profile)
  }

  public func servingSnapshot() throws -> ServingSnapshot? {
    try reconcileIfNeeded()
    let current = try activation()
    guard let account = current.accountID, let profile = current.profileID else { return nil }
    guard let plan = try installedPlan(for: account) else { return nil }
    return ServingSnapshot(
      activation: current.token,
      accountID: account,
      profileID: profile,
      plan: plan,
      profile: try self.profile(account: account, profile: profile)
    )
  }

  public func artifactBytes(account: AccountID, named key: String) throws -> Data {
    try reconcileIfNeeded()
    guard let generation = try slots(account).first else { throw StoreFailure.noPlan }
    let verified = try inspect(
      account: account,
      directory: AccountLayout.generation(account, generation),
      profile: nil,
      requireSeal: true
    )
    guard let expected = verified.artifactSHA256[key] else { throw StoreFailure.missingArtifact }
    let manifest = try PlanManifestParser.parse(verified.manifestBytes)
    guard let artifact = manifest.artifacts.first(where: { $0.key == key }) else { throw StoreFailure.missingArtifact }
    let data = try files.read("\(AccountLayout.generation(account, generation))/files/\(artifact.path)")
    guard SHA256.hex(of: data) == expected else { throw StoreFailure.corrupt }
    return data
  }

  public func diagnostic(for account: AccountID) throws -> PlanDiagnostic? {
    try reconcileIfNeeded()
    guard files.exists(AccountLayout.diagnostic(account)) else { return nil }
    let object = try jsonObject(AccountLayout.diagnostic(account))
    guard let reason = JSON.string(object["reason"] ?? NSNull()),
      let updateNeeded = JSON.boolean(object["updateNeeded"] ?? NSNull()),
      let recorded = JSON.integer(object["recordedAt"] ?? NSNull())
    else { return nil }
    return PlanDiagnostic(
      accountID: account,
      reason: reason,
      updateNeeded: updateNeeded,
      recordedAt: Date(timeIntervalSince1970: TimeInterval(recorded) / 1000)
    )
  }

  func backoffUntil(account: AccountID) throws -> Date? {
    try reconcileIfNeeded()
    guard files.exists(AccountLayout.backoff(account)) else { return nil }
    guard let object = try? jsonObject(AccountLayout.backoff(account)),
      let millis = JSON.integer(object["nextAttemptAt"] ?? NSNull())
    else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(millis) / 1000)
  }

  func noteFailure(account: AccountID) throws -> Date {
    try reconcileIfNeeded()
    let previous = try failureCount(account)
    let count = previous + 1
    let delay = min(900, 30 * (1 << min(count - 1, 5)))
    let until = clock.now().addingTimeInterval(TimeInterval(delay))
    try writeJSON(
      ["failureCount": count, "nextAttemptAt": Int(until.timeIntervalSince1970 * 1000)],
      AccountLayout.backoff(account)
    )
    return until
  }

  func isPaused(account: AccountID) -> Bool {
    files.exists(AccountLayout.pause(account))
  }

  func pauseUnauthorized(account: AccountID) throws {
    try writeJSON(["reason": "unauthorized"], AccountLayout.pause(account))
    try record(PlanRejection(reason: "unauthorized", updateNeeded: false, backsOff: false), account: account)
  }

  func record(_ rejection: PlanRejection, account: AccountID) throws {
    let millis = Int(clock.now().timeIntervalSince1970 * 1000)
    try writeJSON(
      ["reason": rejection.reason, "updateNeeded": rejection.updateNeeded, "recordedAt": millis],
      AccountLayout.diagnostic(account)
    )
  }

  func beginStaging(account: AccountID) throws -> String {
    try reconcileIfNeeded()
    try files.remove(AccountLayout.stagingRoot(account))
    let attempt = try allocateAttempt(account)
    let directory = AccountLayout.staging(account, attempt)
    try files.write(Data(), to: "\(directory)/.started")
    try files.remove("\(directory)/.started")
    return attempt
  }

  func stageManifest(account: AccountID, staging: String, bytes: Data) throws {
    try files.write(bytes, to: "\(AccountLayout.staging(account, staging))/manifest.json")
  }

  func stageArtifact(account: AccountID, staging: String, artifact: ArtifactRef, bytes: Data) throws {
    guard bytes.count == artifact.byteCount else {
      throw PlanRejection(reason: "size-mismatch:\(artifact.key)", updateNeeded: true, backsOff: true)
    }
    guard SHA256.hex(of: bytes) == artifact.sha256 else {
      throw PlanRejection(reason: "hash-mismatch:\(artifact.key)", updateNeeded: true, backsOff: true)
    }
    try PlanManifestParser.validate(key: artifact.key, data: bytes)
    try files.write(bytes, to: "\(AccountLayout.staging(account, staging))/files/\(artifact.path)")
  }

  func stageProfile(account: AccountID, staging: String, profile: ProfileID, write: ProfileWrite) throws {
    let directory = AccountLayout.staging(account, staging)
    if let current = try slots(account).first {
      let source = "\(AccountLayout.generation(account, current))/profile"
      for name in try files.children(source) where profileFileID(name) != profile.rawValue && profileFileID(name) != nil {
        let bytes = try files.read("\(source)/\(name)")
        if name.hasSuffix(".json"), (try? ProfileDocumentParser.parse(bytes)) == nil { continue }
        try files.write(bytes, to: "\(directory)/profile/\(name)")
      }
    }
    switch write {
    case .document(let bytes):
      _ = try ProfileDocumentParser.parse(bytes)
      try files.write(bytes, to: "\(directory)/profile/\(profile.rawValue).json")
    case .removed:
      try files.write(Data(), to: "\(directory)/profile/\(profile.rawValue).absent")
    }
  }

  func verifyStaging(account: AccountID, staging: String, profile: ProfileID) throws -> VerifiedInstall {
    try inspect(account: account, directory: AccountLayout.staging(account, staging), profile: profile, requireSeal: false)
  }

  func sealStaging(account: AccountID, staging: String, verified: VerifiedInstall) throws {
    try writeJSON(
      [
        "version": verified.version.rawValue,
        "profile": verified.profileID.rawValue,
        "removed": verified.profileRemoved,
      ],
      "\(AccountLayout.staging(account, staging))/sealed.json"
    )
  }

  func commitStaging(account: AccountID, staging: String, activation: UInt64) throws -> CommitEffect {
    let currentActivation = try self.activation()
    guard currentActivation.token == activation, currentActivation.accountID == account else {
      try files.remove(AccountLayout.staging(account, staging))
      return .staleActivation
    }
    let directory = AccountLayout.staging(account, staging)
    guard files.exists("\(directory)/sealed.json") else {
      try files.remove(directory)
      return .rejected(PlanRejection(reason: "incomplete-install", updateNeeded: false, backsOff: false))
    }
    let seal = try jsonObject("\(directory)/sealed.json")
    guard let profileText = JSON.string(seal["profile"] ?? NSNull()), let profile = ProfileID(profileText) else {
      try files.remove(directory)
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    let verified: VerifiedInstall
    do {
      verified = try inspect(account: account, directory: directory, profile: profile, requireSeal: true)
    } catch let rejection as PlanRejection {
      try files.remove(directory)
      try record(rejection, account: account)
      return .rejected(rejection)
    }
    if let installed = try installedPlan(for: account), verified.version < installed.version {
      let rejection = PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false)
      try files.remove(directory)
      try record(rejection, account: account)
      return .rejected(rejection)
    }
    if try sameAsCurrent(account: account, verified: verified) {
      try files.remove(directory)
      try files.remove(AccountLayout.diagnostic(account))
      try files.remove(AccountLayout.backoff(account))
      return .unchanged(verified.version)
    }
    let destination = AccountLayout.generation(account, staging)
    try files.rename(directory, to: destination)
    do {
      try writeCommittedSlots(account: account, staging: staging, verified: verified)
    } catch {
      try? files.remove(destination)
      throw error
    }
    try files.remove(AccountLayout.diagnostic(account))
    try files.remove(AccountLayout.backoff(account))
    try files.remove(AccountLayout.pause(account))
    return .installed(verified.version)
  }

  private func writeCommittedSlots(account: AccountID, staging: String, verified: VerifiedInstall) throws {
    var nextSlots = try slots(account).filter { generation in
      guard let existing = try? inspect(
        account: account,
        directory: AccountLayout.generation(account, generation),
        profile: nil,
        requireSeal: true
      ) else { return false }
      return existing.version != verified.version
    }
    nextSlots.insert(staging, at: 0)
    try writeJSON(["slots": Array(nextSlots.prefix(keptGenerations))], AccountLayout.currentPointer(account))
  }

  func retain(account: AccountID) throws {
    let kept = Set(try slots(account))
    for child in try files.children(AccountLayout.generations(account)) where !kept.contains(child) {
      try files.remove(AccountLayout.generation(account, child))
    }
  }

  func discardStaging(account: AccountID, staging: String) throws {
    try files.remove(AccountLayout.staging(account, staging))
  }

  private func reconcileIfNeeded() throws {
    if didReconcile { return }
    didReconcile = true
    if files.protectedStorageAvailable {
      try reconcile()
    }
  }

  private func reconcile() throws {
    for child in try files.children(AccountLayout.accounts) {
      guard let account = AccountID(child) else { continue }
      try files.remove(AccountLayout.stagingRoot(account))
      var kept: [String] = []
      let original = try slots(account)
      for generation in original {
        if (try? inspect(
          account: account,
          directory: AccountLayout.generation(account, generation),
          profile: nil,
          requireSeal: true
        )) != nil {
          kept.append(generation)
        }
      }
      if kept != original {
        try writeJSON(["slots": kept], AccountLayout.currentPointer(account))
        if original.first != kept.first {
          try record(
            PlanRejection(reason: "unreadable-current", updateNeeded: kept.isEmpty, backsOff: false),
            account: account
          )
        }
      }
      try retain(account: account)
    }
  }

  private func sameAsCurrent(account: AccountID, verified: VerifiedInstall) throws -> Bool {
    guard let generation = try slots(account).first else { return false }
    let current = try inspect(
      account: account,
      directory: AccountLayout.generation(account, generation),
      profile: nil,
      requireSeal: true
    )
    guard current.manifestBytes == verified.manifestBytes else { return false }
    let availability = try profileAvailability(account: account, generation: generation, profile: verified.profileID)
    switch (availability, verified.profileRemoved, verified.profileBytes) {
    case (.removed, true, _):
      return true
    case (.document(let document), false, let bytes?):
      return document.bytes == bytes
    default:
      return false
    }
  }

  private func inspect(
    account: AccountID,
    directory: String,
    profile: ProfileID?,
    requireSeal: Bool
  ) throws -> VerifiedInstall {
    let manifestBytes = try files.read("\(directory)/manifest.json")
    let manifest = try PlanManifestParser.parse(manifestBytes)
    if requireSeal {
      let seal = try jsonObject("\(directory)/sealed.json")
      guard JSON.string(seal["version"] ?? NSNull()) == manifest.version.rawValue else {
        throw PlanRejection.unreadable("unreadable-manifest")
      }
    }
    var hashes: [String: String] = [:]
    for artifact in manifest.artifacts {
      let relative = "\(directory)/files/\(artifact.path)"
      guard files.exists(relative) else { throw PlanRejection.missing("artifacts.\(artifact.key)") }
      let bytes = try files.read(relative)
      guard bytes.count == artifact.byteCount else {
        throw PlanRejection(reason: "size-mismatch:\(artifact.key)", updateNeeded: true, backsOff: true)
      }
      guard SHA256.hex(of: bytes) == artifact.sha256 else {
        throw PlanRejection(reason: "hash-mismatch:\(artifact.key)", updateNeeded: true, backsOff: true)
      }
      try PlanManifestParser.validate(key: artifact.key, data: bytes)
      hashes[artifact.key] = artifact.sha256
    }
    guard let storedProfile = profile ?? ProfileID("profile") else { throw StoreFailure.corrupt }
    var removed = false
    var profileBytes: Data?
    if let profile {
      let document = "\(directory)/profile/\(profile.rawValue).json"
      let absent = "\(directory)/profile/\(profile.rawValue).absent"
      if files.exists(document) && !files.exists(absent) {
        let bytes = try files.read(document)
        _ = try ProfileDocumentParser.parse(bytes)
        profileBytes = bytes
      } else if files.exists(absent) && !files.exists(document) {
        removed = true
      } else {
        throw PlanRejection.missing("profile")
      }
    }
    return VerifiedInstall(
      version: manifest.version,
      generatedAt: manifest.generatedAt,
      tleEpoch: manifest.tleEpoch,
      manifestBytes: manifestBytes,
      artifactSHA256: hashes,
      profileID: storedProfile,
      profileRemoved: removed,
      profileBytes: profileBytes
    )
  }

  private func profileAvailability(account: AccountID, generation: String, profile: ProfileID) throws -> ProfileAvailability {
    let directory = AccountLayout.generation(account, generation)
    let document = "\(directory)/profile/\(profile.rawValue).json"
    let absent = "\(directory)/profile/\(profile.rawValue).absent"
    if files.exists(absent) && !files.exists(document) { return .removed }
    guard files.exists(document) else { return .notInstalled }
    let bytes = try files.read(document)
    return .document(try ProfileDocumentParser.parse(bytes))
  }

  private func slots(_ account: AccountID) throws -> [String] {
    guard files.exists(AccountLayout.currentPointer(account)) else { return [] }
    let object = try jsonObject(AccountLayout.currentPointer(account))
    guard let values = JSON.array(object["slots"] ?? NSNull()) else { return [] }
    return values.compactMap { JSON.string($0) }.filter(AccountID.isPathToken)
  }

  private func allocateAttempt(_ account: AccountID) throws -> String {
    let path = AccountLayout.nextAttempt(account)
    let current: Int
    if files.exists(path), let object = try? jsonObject(path), let number = JSON.integer(object["n"] ?? NSNull()) {
      current = number
    } else {
      current = 0
    }
    let next = current + 1
    try writeJSON(["n": next], path)
    return String(format: "%08d", next)
  }

  private func failureCount(_ account: AccountID) throws -> Int {
    guard files.exists(AccountLayout.backoff(account)) else { return 0 }
    let object = try jsonObject(AccountLayout.backoff(account))
    return JSON.integer(object["failureCount"] ?? NSNull()) ?? 0
  }

  private func profileFileID(_ name: String) -> String? {
    if name.hasSuffix(".json") { return String(name.dropLast(5)) }
    if name.hasSuffix(".absent") { return String(name.dropLast(7)) }
    return nil
  }

  private func jsonObject(_ relative: String) throws -> [String: Any] {
    let data = try files.read(relative)
    guard let object = try JSON.object(JSON.value(from: data)) else { throw StoreFailure.corrupt }
    return object
  }

  private func writeJSON(_ object: Any, _ relative: String) throws {
    try files.write(try JSON.data(from: object), to: relative)
  }
}
