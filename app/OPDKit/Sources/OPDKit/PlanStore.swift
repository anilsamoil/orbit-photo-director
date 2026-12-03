import Foundation

/// Installed plans for each account. Authorization, generations, and the current pointer are separate records.
public actor PlanStore {
  private let files: DirectoryFileRoot
  private let clock: any OPDClock
  private let keptGenerations = 3
  private var session = Activation.signedOut
  private var sessionLoaded = false
  private var recovered = false
  private var nextAttempt: UInt64 = 0
  private var live: [String: AttemptID] = [:]
  private var afterSeal: (@Sendable (String) -> Void)?

  public init(root: DirectoryFileRoot, clock: any OPDClock) {
    files = root
    self.clock = clock
  }

  public func storageAvailable() -> Bool {
    files.protectedStorageAvailable()
  }

  public func now() -> Date {
    clock.now()
  }

  func setAfterSeal(_ hook: (@Sendable (String) -> Void)?) {
    afterSeal = hook
  }

  func currentAttempt(for account: AccountID) -> AttemptID? {
    live[account.rawValue]
  }

  public func activation() throws -> Activation {
    try recoverIfNeeded()
    try loadSession()
    return session
  }

  /// Starts a new activation. The in-flight attempt id stays; only the token changes.
  @discardableResult
  public func setActiveSession(account: AccountID, profile: ProfileID) throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try loadSession()
    let token = nextToken()
    let activation = Activation(token: token, accountID: account, profileID: profile)
    try writeJSON(
      ["token": Int(token), "account": account.rawValue, "profile": profile.rawValue],
      AccountLayout.session
    )
    session = activation
    sessionLoaded = true
    try? files.remove(AccountLayout.pause(account))
    try? files.remove(AccountLayout.backoff(account))
    return session
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try loadSession()
    let token = nextToken()
    let activation = Activation(token: token, accountID: nil, profileID: nil)
    do {
      try writeJSON(["token": Int(token), "account": NSNull(), "profile": NSNull()], AccountLayout.session)
    } catch {
      session = Activation.signedOut
      sessionLoaded = true
      live.removeAll()
      throw error
    }
    session = activation
    sessionLoaded = true
    live.removeAll()
    return session
  }

  public func versionFloor(for account: AccountID) throws -> PlanVersion? {
    try recoverIfNeeded()
    return try readAuthorization(account).versionFloor
  }

  public func installedPlan(for account: AccountID) throws -> InstalledPlan? {
    try recoverIfNeeded()
    let authorization = try readAuthorization(account)
    guard let verified = selectGeneration(account, authorization) else { return nil }
    let served = verified.manifest.served(granting: Set(authorization.grants.keys))
    var hashes: [String: String] = [:]
    for artifact in served.artifacts { hashes[artifact.key] = artifact.sha256 }
    return InstalledPlan(
      version: served.version,
      generatedAt: served.generatedAt,
      tleEpoch: served.tleEpoch,
      artifactSHA256: hashes,
      manifestBytes: served.bytes
    )
  }

  public func retainedVersions(for account: AccountID) throws -> [PlanVersion] {
    try recoverIfNeeded()
    let authorization = try readAuthorization(account)
    return verifiedGenerations(account, authorization).map(\.version).sorted(by: >)
  }

  public func profile(account: AccountID, profile: ProfileID) throws -> ProfileAvailability {
    try recoverIfNeeded()
    let authorization = try readAuthorization(account)
    if !files.exists(AccountLayout.authorization(account)) && verifiedGenerations(account, authorization).isEmpty {
      return .notInstalled
    }
    guard confirmed(profile.rawValue, authorization) else { return .removed }
    guard let verified = selectGeneration(account, authorization),
      let seal = verified.profiles[profile.rawValue],
      revisionCurrent(profile.rawValue, seal.revision, authorization)
    else { return .notInstalled }
    let path = AccountLayout.profileFile(generationID: verified.id, account: account, profile: profile.rawValue)
    let data = try files.read(path)
    guard SHA256.hex(of: data) == seal.sha256 else { throw StoreFailure.corrupt }
    return .document(try ProfileDocumentParser.parse(data, profile: profile))
  }

  public func servingSnapshot() throws -> ServingSnapshot? {
    let current = try activation()
    guard let account = current.accountID, let profileID = current.profileID else { return nil }
    guard let plan = try installedPlan(for: account) else { return nil }
    return ServingSnapshot(
      activation: current.token,
      accountID: account,
      profileID: profileID,
      plan: plan,
      profile: try profile(account: account, profile: profileID)
    )
  }

  public func artifactBytes(account: AccountID, named key: String) throws -> Data {
    try recoverIfNeeded()
    let authorization = try readAuthorization(account)
    if let owner = PlanManifestParser.profileOwner(key), !confirmed(owner, authorization) {
      throw StoreFailure.missingArtifact
    }
    guard let verified = selectGeneration(account, authorization) else { throw StoreFailure.noPlan }
    let served = verified.manifest.served(granting: Set(authorization.grants.keys))
    guard let artifact = served.artifacts.first(where: { $0.key == key }) else { throw StoreFailure.missingArtifact }
    let data = try files.read("\(AccountLayout.generation(account, verified.id))/files/\(artifact.path)")
    guard data.count == artifact.byteCount, SHA256.hex(of: data) == artifact.sha256 else { throw StoreFailure.corrupt }
    return data
  }

  public func diagnostic(for account: AccountID) throws -> PlanDiagnostic? {
    try recoverIfNeeded()
    guard files.exists(AccountLayout.diagnostic(account)) else { return nil }
    guard let object = try? jsonObject(AccountLayout.diagnostic(account)),
      let reason = JSON.string(object["reason"] ?? NSNull()),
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

  func admitSync() throws -> Admission {
    guard files.protectedStorageAvailable() else { return .deferred }
    try loadSession()
    guard let account = session.accountID, let profile = session.profileID else { return .noSession }
    if files.exists(AccountLayout.pause(account)) { return .paused(session.token) }
    if let until = try backoffUntil(account), clock.now() < until { return .backedOff(until, session.token) }
    nextAttempt += 1
    let attempt = AttemptID(raw: nextAttempt, generation: UUID().uuidString.lowercased())
    live[account.rawValue] = attempt
    return .started(attempt, session.token, account, profile)
  }

  func confirmGrants(
    _ attempt: AttemptID,
    _ activation: UInt64,
    _ account: AccountID,
    _ authorization: AccountAuthorization
  ) throws -> AttemptWrite {
    guard admit(account, attempt, activation) else { return .superseded }
    var stored = try readAuthorization(account)
    stored.revision = authorization.revision
    var grants: [String: String] = [:]
    for profile in authorization.profileIDs {
      grants[profile.rawValue] = authorization.revision
    }
    stored.grants = grants
    try writeAuthorization(stored, account)
    try scrubProfiles(account, stored)
    return .applied
  }

  func publish(
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID,
    profile: ProfileID,
    manifestBytes: Data,
    artifacts: [String: Data],
    download: ProfileDownload
  ) throws -> CommitEffect {
    let generation = attempt.generation
    let staging = AccountLayout.staging(account, generation)
    guard admit(account, attempt, activation) else {
      try? files.remove(staging)
      return .staleActivation
    }
    guard AccountLayout.safeGeneration(generation) else { throw StoreFailure.io("generation") }
    let manifest: PlanManifest
    do {
      manifest = try PlanManifestParser.parse(manifestBytes)
    } catch let rejection as PlanRejection {
      return .rejected(rejection)
    }
    let authorization = try readAuthorization(account)
    if let floor = authorization.versionFloor, manifest.version < floor {
      return .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
    }
    for artifact in manifest.artifacts {
      guard let bytes = artifacts[artifact.path] else { throw PlanRejection.missing("artifacts.\(artifact.key)") }
      let actual = SHA256.hex(of: bytes)
      guard actual == artifact.sha256, bytes.count == artifact.byteCount else {
        let reason = bytes.count == artifact.byteCount ? "hash-mismatch:\(artifact.key)" : "size-mismatch:\(artifact.key)"
        throw PlanRejection(reason: reason, updateNeeded: true, backsOff: true)
      }
      try PlanManifestParser.validate(key: artifact.key, data: bytes)
    }
    for artifact in manifest.artifacts {
      if let owner = PlanManifestParser.profileOwner(artifact.key), !confirmed(owner, authorization) {
        return .rejected(PlanRejection(reason: "ungranted-artifact:\(artifact.key)", updateNeeded: false, backsOff: false))
      }
    }
    let carried = selectGeneration(account, authorization)
    var bindings: [String: (sha: String, revision: String)] = [:]
    if let carried {
      for (id, seal) in carried.profiles where id != profile.rawValue && revisionCurrent(id, seal.revision, authorization) {
        bindings[id] = (seal.sha256, seal.revision)
      }
    }
    let granted = confirmed(profile.rawValue, authorization)
    if granted {
      if case .notFound = download {
        return .rejected(PlanRejection(reason: "ambiguous-profile", updateNeeded: false, backsOff: true))
      }
      if case .confirmedAbsent = download {
        return .rejected(PlanRejection(reason: "ambiguous-profile", updateNeeded: false, backsOff: true))
      }
    }
    var profileBytes: Data?
    if case .body(let body) = download, granted {
      let parsed = try ProfileDocumentParser.parse(body, profile: profile)
      let digest = SHA256.hex(of: parsed.bytes)
      if samePublication(verified: carried, manifest: manifestBytes, version: manifest.version, profile: profile.rawValue, digest: digest, authorization: authorization) {
        return try unchanged(account, attempt, manifest.version, staging)
      }
      if let existing = carried?.profiles[profile.rawValue], existing.sha256 == digest, revisionCurrent(profile.rawValue, existing.revision, authorization) {
        bindings[profile.rawValue] = (existing.sha256, existing.revision)
      } else {
        guard bindDownload(previous: carried, profile: profile.rawValue, generation: generation, sha: digest) != nil else {
          return .rejected(PlanRejection(reason: "removed-regrant", updateNeeded: false, backsOff: false))
        }
        profileBytes = parsed.bytes
        bindings[profile.rawValue] = (digest, authorization.grants[profile.rawValue] ?? authorization.revision)
      }
    } else if !granted,
      samePublication(verified: carried, manifest: manifestBytes, version: manifest.version, profile: profile.rawValue, digest: nil, authorization: authorization)
    {
      return try unchanged(account, attempt, manifest.version, staging)
    }
    for artifact in manifest.artifacts {
      try files.write(artifacts[artifact.path] ?? Data(), to: "\(staging)/files/\(artifact.path)")
    }
    if let profileBytes {
      try files.write(profileBytes, to: "\(staging)/profile/\(AccountLayout.encode(profile.rawValue)).json")
    }
    if let carried {
      for id in bindings.keys where id != profile.rawValue || profileBytes == nil {
        let source = AccountLayout.profileFile(generationID: carried.id, account: account, profile: id)
        let data = try files.read(source)
        try files.write(data, to: "\(staging)/profile/\(AccountLayout.encode(id)).json")
      }
    }
    try files.write(manifestBytes, to: "\(staging)/manifest.json")
    guard admit(account, attempt, activation) else {
      try? files.remove(staging)
      return .staleActivation
    }
    try audit(manifest: manifest, manifestBytes: manifestBytes, directory: staging, bindings: bindings)
    var sealedProfiles: [String: Any] = [:]
    for (id, seal) in bindings {
      sealedProfiles[id] = ["revision": seal.revision, "sha256": seal.sha]
    }
    try writeJSON(
      [
        "generation": generation,
        "manifestSHA256": SHA256.hex(of: manifestBytes),
        "profiles": sealedProfiles,
        "version": manifest.version.rawValue,
      ],
      "\(staging)/sealed.json"
    )
    afterSeal?(staging)
    try audit(manifest: manifest, manifestBytes: manifestBytes, directory: staging, bindings: bindings)
    let destination = AccountLayout.generation(account, generation)
    try files.rename(staging, to: destination)
    guard admit(account, attempt, activation) else { return .staleActivation }
    guard verifyGeneration(account, generation, authorization) != nil else {
      return .rejected(PlanRejection.unreadable("unreadable-manifest"))
    }
    try writeJSON(
      [
        "generation": generation,
        "manifestSHA256": SHA256.hex(of: manifestBytes),
        "version": manifest.version.rawValue,
      ],
      AccountLayout.currentPointer(account)
    )
    if authorization.versionFloor == nil || manifest.version > authorization.versionFloor! {
      var raised = authorization
      raised.versionFloor = manifest.version
      try writeAuthorization(raised, account)
    }
    try? files.remove(AccountLayout.diagnostic(account))
    try? files.remove(AccountLayout.backoff(account))
    try? files.remove(AccountLayout.pause(account))
    finishAttempt(account, attempt)
    try collect(account, authorization)
    return .installed(manifest.version)
  }

  func failAttempt(
    _ attempt: AttemptID,
    _ activation: UInt64,
    _ account: AccountID,
    _ rejection: PlanRejection
  ) throws -> AttemptWrite {
    guard admit(account, attempt, activation) else { return .superseded }
    try writeDiagnostic(rejection, account)
    if rejection.backsOff { try writeBackoff(account) }
    finishAttempt(account, attempt)
    return .applied
  }

  func pauseAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID) throws -> AttemptWrite {
    guard admit(account, attempt, activation) else { return .superseded }
    try writeJSON(["reason": "unauthorized"], AccountLayout.pause(account))
    try writeDiagnostic(PlanRejection(reason: "unauthorized", updateNeeded: false, backsOff: false), account)
    finishAttempt(account, attempt)
    return .applied
  }

  func discardStaging(account: AccountID, attempt: AttemptID) {
    try? files.remove(AccountLayout.staging(account, attempt.generation))
  }

  private func unchanged(_ account: AccountID, _ attempt: AttemptID, _ version: PlanVersion, _ staging: String) throws -> CommitEffect {
    try? files.remove(staging)
    try? files.remove(AccountLayout.diagnostic(account))
    try? files.remove(AccountLayout.backoff(account))
    finishAttempt(account, attempt)
    return .unchanged(version)
  }

  private func confirmed(_ profile: String, _ authorization: StoredAuthorization) -> Bool {
    authorization.grants[profile] != nil
  }

  private func revisionCurrent(_ profile: String, _ revision: String, _ authorization: StoredAuthorization) -> Bool {
    authorization.grants[profile] == revision
  }

  private func bindDownload(previous: VerifiedGeneration?, profile: String, generation: String, sha: String) -> DocumentRef? {
    _ = previous
    _ = profile
    _ = generation
    return DocumentRef(generation: generation, sha256: sha)
  }

  private func admit(_ account: AccountID, _ attempt: AttemptID, _ activation: UInt64) -> Bool {
    session.token == activation && session.accountID == account && live[account.rawValue]?.raw == attempt.raw
  }

  private func finishAttempt(_ account: AccountID, _ attempt: AttemptID) {
    if live[account.rawValue]?.raw == attempt.raw { live[account.rawValue] = nil }
  }

  private func samePublication(
    verified: VerifiedGeneration?,
    manifest: Data,
    version: PlanVersion,
    profile: String,
    digest: String?,
    authorization: StoredAuthorization
  ) -> Bool {
    guard let verified, verified.version == version, verified.manifestSHA256 == SHA256.hex(of: manifest) else { return false }
    if let digest {
      return verified.profiles[profile]?.sha256 == digest && revisionCurrent(profile, verified.profiles[profile]?.revision ?? "", authorization)
    }
    return verified.profiles[profile] == nil
  }

  private func audit(
    manifest: PlanManifest,
    manifestBytes: Data,
    directory: String,
    bindings: [String: (sha: String, revision: String)]
  ) throws {
    let manifestOnDisk = try files.read("\(directory)/manifest.json")
    guard SHA256.hex(of: manifestOnDisk) == SHA256.hex(of: manifestBytes),
      (try? PlanManifestParser.parse(manifestOnDisk)) != nil
    else {
      throw PlanRejection.unreadable("unreadable-manifest")
    }
    for artifact in manifest.artifacts {
      let data = try files.read("\(directory)/files/\(artifact.path)")
      guard data.count == artifact.byteCount, SHA256.hex(of: data) == artifact.sha256 else {
        throw PlanRejection(reason: "hash-mismatch:\(artifact.key)", updateNeeded: true, backsOff: true)
      }
      try PlanManifestParser.validate(key: artifact.key, data: data)
    }
    for (id, seal) in bindings {
      guard let profile = ProfileID(id) else {
        throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
      }
      let data = try files.read("\(directory)/profile/\(AccountLayout.encode(id)).json")
      guard SHA256.hex(of: data) == seal.sha else {
        throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
      }
      _ = try ProfileDocumentParser.parse(data, profile: profile)
    }
  }

  private func selectGeneration(_ account: AccountID, _ authorization: StoredAuthorization) -> VerifiedGeneration? {
    let verified = verifiedGenerations(account, authorization)
    if let hint = pointerHint(account),
      let pointed = verified.first(where: { $0.id == hint }),
      authorization.versionFloor == nil || pointed.version >= authorization.versionFloor!
    {
      return pointed
    }
    let eligible = verified.filter { authorization.versionFloor == nil || $0.version >= authorization.versionFloor! }
    if let best = eligible.max(by: { $0.version < $1.version }) { return best }
    return verified.max(by: { $0.version < $1.version })
  }

  private func verifiedGenerations(_ account: AccountID, _ authorization: StoredAuthorization) -> [VerifiedGeneration] {
    let names = (try? files.children(AccountLayout.generations(account))) ?? []
    return names.compactMap { verifyGeneration(account, $0, authorization) }
  }

  private func verifyGeneration(_ account: AccountID, _ id: String, _ authorization: StoredAuthorization) -> VerifiedGeneration? {
    guard AccountLayout.safeGeneration(id) else { return nil }
    let directory = AccountLayout.generation(account, id)
    guard let seal = readSeal("\(directory)/sealed.json"),
      seal.generation == id,
      let manifestBytes = try? files.read("\(directory)/manifest.json"),
      SHA256.hex(of: manifestBytes) == seal.manifestSHA256,
      let manifest = try? PlanManifestParser.parse(manifestBytes),
      manifest.version == seal.version
    else { return nil }
    for artifact in manifest.artifacts {
      if let owner = PlanManifestParser.profileOwner(artifact.key), !confirmed(owner, authorization) { continue }
      guard let data = try? files.read("\(directory)/files/\(artifact.path)"),
        data.count == artifact.byteCount,
        SHA256.hex(of: data) == artifact.sha256,
        (try? PlanManifestParser.validate(key: artifact.key, data: data)) != nil
      else { return nil }
    }
    for (profile, entry) in seal.profiles where revisionCurrent(profile, entry.revision, authorization) {
      guard let data = try? files.read("\(directory)/profile/\(AccountLayout.encode(profile)).json"),
        SHA256.hex(of: data) == entry.sha256,
        let profileID = ProfileID(profile),
        (try? ProfileDocumentParser.parse(data, profile: profileID)) != nil
      else { return nil }
    }
    return VerifiedGeneration(
      id: id,
      version: manifest.version,
      manifestSHA256: seal.manifestSHA256,
      manifest: manifest,
      manifestBytes: manifestBytes,
      profiles: seal.profiles
    )
  }

  private func collect(_ account: AccountID, _ authorization: StoredAuthorization) throws {
    let verified = verifiedGenerations(account, authorization).sorted { $0.version > $1.version }
    var keep = Set(verified.prefix(keptGenerations).map(\.id))
    if let served = selectGeneration(account, authorization) { keep.insert(served.id) }
    if let hint = pointerHint(account) { keep.insert(hint) }
    let names = (try? files.children(AccountLayout.generations(account))) ?? []
    for name in names where !keep.contains(name) {
      try files.remove(AccountLayout.generation(account, name))
    }
  }

  private func scrubProfiles(_ account: AccountID, _ authorization: StoredAuthorization) throws {
    let names = (try? files.children(AccountLayout.generations(account))) ?? []
    for id in names {
      let directory = AccountLayout.generation(account, id)
      guard let seal = readSeal("\(directory)/sealed.json") else { continue }
      for (profile, entry) in seal.profiles where !revisionCurrent(profile, entry.revision, authorization) {
        try? files.remove("\(directory)/profile/\(AccountLayout.encode(profile)).json")
      }
      if let manifest = try? PlanManifestParser.parse(try files.read("\(directory)/manifest.json")) {
        for artifact in manifest.artifacts {
          guard let owner = PlanManifestParser.profileOwner(artifact.key), !confirmed(owner, authorization) else { continue }
          try? files.remove("\(directory)/files/\(artifact.path)")
        }
      }
    }
  }

  private func recoverIfNeeded() throws {
    if recovered || !files.protectedStorageAvailable() { return }
    recovered = true
    let names = (try? files.children(AccountLayout.accounts)) ?? []
    for name in names {
      try? files.remove("accounts/\(name)/staging")
    }
  }

  private func loadSession() throws {
    if sessionLoaded { return }
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    if files.exists(AccountLayout.session) {
      let object = try jsonObject(AccountLayout.session)
      guard let token = JSON.integer(object["token"] ?? NSNull()), token > 0 else { throw StoreFailure.corrupt }
      let account = (object["account"] as? String).flatMap(AccountID.init)
      let profile = (object["profile"] as? String).flatMap(ProfileID.init)
      guard (account == nil) == (profile == nil) else { throw StoreFailure.corrupt }
      session = Activation(token: UInt64(token), accountID: account, profileID: profile)
    }
    sessionLoaded = true
  }

  private func nextToken() -> UInt64 {
    let token = session.token &+ 1
    return token == 0 ? 1 : token
  }

  private func backoffUntil(_ account: AccountID) throws -> Date? {
    guard files.exists(AccountLayout.backoff(account)) else { return nil }
    guard let object = try? jsonObject(AccountLayout.backoff(account)),
      let millis = JSON.integer(object["nextAttemptAt"] ?? NSNull())
    else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(millis) / 1000)
  }

  private func pointerHint(_ account: AccountID) -> String? {
    guard let object = try? jsonObject(AccountLayout.currentPointer(account)),
      let generation = JSON.string(object["generation"] ?? NSNull()),
      AccountLayout.safeGeneration(generation)
    else { return nil }
    return generation
  }

  private func readSeal(_ relative: String) -> SealDocument? {
    guard let object = try? jsonObject(relative),
      let generation = JSON.string(object["generation"] ?? NSNull()),
      let digest = JSON.string(object["manifestSHA256"] ?? NSNull()),
      let versionText = JSON.string(object["version"] ?? NSNull()),
      let version = PlanVersion(versionText)
    else { return nil }
    var profiles: [String: ProfileSeal] = [:]
    if object.keys.contains("profiles"), let raw = JSON.object(object["profiles"] ?? NSNull()) {
      for (id, value) in raw {
        guard let entry = JSON.object(value),
          let sha = JSON.string(entry["sha256"] ?? NSNull()),
          let revision = JSON.string(entry["revision"] ?? NSNull())
        else { return nil }
        profiles[id] = ProfileSeal(sha256: sha, revision: revision)
      }
    }
    return SealDocument(generation: generation, manifestSHA256: digest, version: version, profiles: profiles)
  }

  private func readPointer(_ account: AccountID) -> PublishedRecord? {
    readPointer(at: AccountLayout.currentPointer(account))
  }

  private func readPointer(at relative: String) -> PublishedRecord? {
    guard let object = try? jsonObject(relative),
      let generation = JSON.string(object["generation"] ?? NSNull()),
      AccountLayout.safeGeneration(generation),
      let digest = JSON.string(object["manifestSHA256"] ?? NSNull()),
      let versionText = JSON.string(object["version"] ?? NSNull()),
      let version = PlanVersion(versionText),
      let profiles = JSON.object(object["profiles"] ?? NSNull())
    else { return nil }
    var bindings: [String: DocumentRef] = [:]
    for (id, value) in profiles {
      guard let entry = JSON.object(value) else { return nil }
      if JSON.boolean(entry["removed"] ?? NSNull()) == true { return nil }
      guard let bound = JSON.string(entry["generation"] ?? NSNull()),
        AccountLayout.safeGeneration(bound),
        let sha = JSON.string(entry["sha256"] ?? NSNull())
      else { return nil }
      bindings[id] = DocumentRef(generation: bound, sha256: sha)
    }
    let previous = JSON.string(object["previous"] ?? NSNull())
    if let previous, !AccountLayout.safeGeneration(previous) { return nil }
    return PublishedRecord(
      generation: generation,
      previous: previous,
      manifestSHA256: digest,
      version: version,
      profiles: bindings
    )
  }

  private func readAuthorization(_ account: AccountID) throws -> StoredAuthorization {
    let path = AccountLayout.authorization(account)
    guard files.exists(path) else { return .empty }
    let object = try jsonObject(path)
    let revision = JSON.string(object["revision"] ?? NSNull()) ?? ""
    var grants: [String: String] = [:]
    if object.keys.contains("grants") {
      guard let raw = JSON.object(object["grants"] ?? NSNull()) else { throw StoreFailure.corrupt }
      for (id, value) in raw {
        guard let revision = JSON.string(value) else { throw StoreFailure.corrupt }
        grants[id] = revision
      }
    }
    var floor: PlanVersion?
    if object.keys.contains("versionFloor") {
      guard let text = JSON.string(object["versionFloor"] ?? NSNull()), let parsed = PlanVersion(text) else {
        throw StoreFailure.corrupt
      }
      floor = parsed
    }
    return StoredAuthorization(revision: revision, grants: grants, versionFloor: floor)
  }

  private func writeAuthorization(_ authorization: StoredAuthorization, _ account: AccountID) throws {
    try writeJSON(encode(authorization), AccountLayout.authorization(account))
  }

  private func encode(_ authorization: StoredAuthorization) -> [String: Any] {
    var object: [String: Any] = ["grants": authorization.grants, "revision": authorization.revision]
    if let floor = authorization.versionFloor { object["versionFloor"] = floor.rawValue }
    return object
  }

  private func encode(_ record: PublishedRecord) -> [String: Any] {
    var profiles: [String: Any] = [:]
    for (id, ref) in record.profiles {
      profiles[id] = ["generation": ref.generation, "sha256": ref.sha256]
    }
    var object: [String: Any] = [
      "generation": record.generation,
      "manifestSHA256": record.manifestSHA256,
      "profiles": profiles,
      "version": record.version.rawValue,
    ]
    if let previous = record.previous { object["previous"] = previous }
    return object
  }

  private func generationVersion(_ account: AccountID, _ id: String) -> PlanVersion? {
    guard let manifest = try? PlanManifestParser.parse(try files.read(manifestPath(account, id))) else { return nil }
    return manifest.version
  }

  private func writeBackoff(_ account: AccountID) throws {
    let count = ((try? jsonObject(AccountLayout.backoff(account))).flatMap { JSON.integer($0["failureCount"] ?? NSNull()) } ?? 0) + 1
    let delay = min(900, 30 * (1 << min(count - 1, 5)))
    let until = clock.now().addingTimeInterval(TimeInterval(delay))
    try writeJSON(
      ["failureCount": count, "nextAttemptAt": Int(until.timeIntervalSince1970 * 1000)],
      AccountLayout.backoff(account)
    )
  }

  private func writeDiagnostic(_ rejection: PlanRejection, _ account: AccountID) throws {
    let millis = Int(clock.now().timeIntervalSince1970 * 1000)
    try writeJSON(
      ["reason": rejection.reason, "updateNeeded": rejection.updateNeeded, "recordedAt": millis],
      AccountLayout.diagnostic(account)
    )
  }

  private func manifestPath(_ account: AccountID, _ generation: String) -> String {
    "\(AccountLayout.generation(account, generation))/manifest.json"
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

private struct ProfileSeal {
  var sha256: String
  var revision: String
}

private struct SealDocument {
  var generation: String
  var manifestSHA256: String
  var version: PlanVersion
  var profiles: [String: ProfileSeal]
}

private struct VerifiedGeneration {
  var id: String
  var version: PlanVersion
  var manifestSHA256: String
  var manifest: PlanManifest
  var manifestBytes: Data
  var profiles: [String: ProfileSeal]
}
