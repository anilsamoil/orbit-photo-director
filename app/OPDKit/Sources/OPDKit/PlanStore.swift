import Foundation

/// Installed plans for each account. Every mutation is admitted here with the attempt and activation that started it.
public actor PlanStore {
  private let files: DirectoryFileRoot
  private let clock: any OPDClock
  private let keptCommits = 3
  private var session = Activation.signedOut
  private var sessionLoaded = false
  private var recovered = false
  private var nextAttempt: UInt64 = 0
  private var nextCommit: [String: UInt64] = [:]
  private var liveAttempt: [String: UInt64] = [:]
  private var halt: DurableHalt?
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

  func setHalt(_ halt: DurableHalt?) {
    self.halt = halt
  }

  func setAfterSeal(_ hook: (@Sendable (String) -> Void)?) {
    afterSeal = hook
  }

  public func activation() throws -> Activation {
    try recoverIfNeeded()
    try loadSession()
    return session
  }

  /// Starts a new activation. Attempts still holding the previous token cannot publish or pause.
  @discardableResult
  public func setActiveSession(account: AccountID, profile: ProfileID) throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try loadSession()
    let token = session.token &+ 1
    let next = token == 0 ? 1 : token
    session = Activation(token: next, accountID: account, profileID: profile)
    try writeJSON(
      ["token": Int(next), "account": account.rawValue, "profile": profile.rawValue],
      AccountLayout.session
    )
    try? files.remove(AccountLayout.pause(account))
    try? files.remove(AccountLayout.backoff(account))
    liveAttempt[account.rawValue] = nil
    return session
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try loadSession()
    let token = session.token &+ 1
    let next = token == 0 ? 1 : token
    session = Activation(token: next, accountID: nil, profileID: nil)
    try writeJSON(["token": Int(next), "account": NSNull(), "profile": NSNull()], AccountLayout.session)
    liveAttempt.removeAll()
    return session
  }

  public func installedPlan(for account: AccountID) throws -> InstalledPlan? {
    try recoverIfNeeded()
    guard let record = head(account) else { return nil }
    let manifestBytes = try files.read(manifestPath(account, record.generation))
    let manifest = try PlanManifestParser.parse(manifestBytes)
    return InstalledPlan(
      version: manifest.version,
      generatedAt: manifest.generatedAt,
      tleEpoch: manifest.tleEpoch,
      artifactSHA256: Dictionary(uniqueKeysWithValues: manifest.artifacts.map { ($0.key, $0.sha256) }),
      manifestBytes: manifestBytes
    )
  }

  public func retainedVersions(for account: AccountID) throws -> [PlanVersion] {
    try recoverIfNeeded()
    return verifiedCommits(account).prefix(keptCommits).map(\.version)
  }

  public func profile(account: AccountID, profile: ProfileID) throws -> ProfileAvailability {
    try recoverIfNeeded()
    guard let record = head(account) else { return .notInstalled }
    return try availability(account: account, record: record, profile: profile)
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
    guard let record = head(account) else { throw StoreFailure.noPlan }
    let manifest = try PlanManifestParser.parse(try files.read(manifestPath(account, record.generation)))
    guard let artifact = manifest.artifacts.first(where: { $0.key == key }) else { throw StoreFailure.missingArtifact }
    let data = try files.read("\(AccountLayout.generation(account, record.generation))/files/\(artifact.path)")
    guard SHA256.hex(of: data) == artifact.sha256 else { throw StoreFailure.corrupt }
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

  func backoffUntil(account: AccountID) throws -> Date? {
    guard files.exists(AccountLayout.backoff(account)) else { return nil }
    guard let object = try? jsonObject(AccountLayout.backoff(account)),
      let millis = JSON.integer(object["nextAttemptAt"] ?? NSNull())
    else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(millis) / 1000)
  }

  func isPaused(account: AccountID) -> Bool {
    files.exists(AccountLayout.pause(account))
  }

  func beginAttempt(account: AccountID, activation: UInt64) throws -> AttemptID {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try loadSession()
    guard session.token == activation, session.accountID == account else {
      throw PlanRejection(reason: "stale-activation", updateNeeded: false, backsOff: false)
    }
    nextAttempt += 1
    liveAttempt[account.rawValue] = nextAttempt
    return AttemptID(raw: nextAttempt)
  }

  func commitDownload(
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID,
    profile: ProfileID,
    manifestBytes: Data,
    artifacts: [String: Data],
    download: ProfileDownload,
    grantsAtStart: AccountAuthorization,
    grantsAtEnd: AccountAuthorization,
    haltAt: InstallStep?
  ) throws -> CommitEffect {
    let staging = AccountLayout.staging(account, attempt.raw)
    guard admit(account, attempt, activation) else {
      try? files.remove(staging)
      return .staleActivation
    }
    guard grantsAtStart.revision == grantsAtEnd.revision,
      Set(grantsAtStart.profileIDs) == Set(grantsAtEnd.profileIDs)
    else {
      try? files.remove(staging)
      return .rejected(PlanRejection(reason: "grant-changed", updateNeeded: false, backsOff: false))
    }
    let grants = grantsAtEnd
    let manifest: PlanManifest
    do {
      manifest = try PlanManifestParser.parse(manifestBytes)
    } catch let rejection as PlanRejection {
      try? files.remove(staging)
      return .rejected(rejection)
    }
    if let current = head(account), manifest.version < current.version {
      try? files.remove(staging)
      return .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
    }
    for artifact in manifest.artifacts {
      guard let bytes = artifacts[artifact.path] else {
        throw PlanRejection.missing("artifacts.\(artifact.key)")
      }
      let actual = SHA256.hex(of: bytes)
      guard actual == artifact.sha256, bytes.count == artifact.byteCount else {
        let reason = bytes.count == artifact.byteCount ? "hash-mismatch:\(artifact.key)" : "size-mismatch:\(artifact.key)"
        throw PlanRejection(reason: reason, updateNeeded: true, backsOff: true)
      }
      try PlanManifestParser.validate(key: artifact.key, data: bytes)
    }
    if halt == .artifactWritten { throw InstallInterruption() }
    let granted = Set(grants.profileIDs.map(\.rawValue))
    var bindings = carriedBindings(account: account, granted: granted)
    if granted.contains(profile.rawValue) {
      if case .notFound = download {
        try? files.remove(staging)
        return .rejected(PlanRejection(reason: "ambiguous-profile", updateNeeded: false, backsOff: true))
      }
    } else {
      bindings[profile.rawValue] = .removed
    }
    if case .body(let body) = download, granted.contains(profile.rawValue) {
      let parsed = try ProfileDocumentParser.parse(body)
      let digest = SHA256.hex(of: parsed.bytes)
      if samePublication(account: account, manifest: manifestBytes, version: manifest.version, grants: grants, profile: profile.rawValue, digest: digest, removed: false) {
        try? files.remove(staging)
        try? files.remove(AccountLayout.diagnostic(account))
        try? files.remove(AccountLayout.backoff(account))
        return .unchanged(manifest.version)
      }
      try files.write(parsed.bytes, to: "\(staging)/profile/\(AccountLayout.encode(profile.rawValue)).json")
      bindings[profile.rawValue] = .document(generation: AccountLayout.padded(attempt.raw), sha256: digest)
    } else if !granted.contains(profile.rawValue),
      samePublication(account: account, manifest: manifestBytes, version: manifest.version, grants: grants, profile: profile.rawValue, digest: nil, removed: true)
    {
      try? files.remove(staging)
      return .unchanged(manifest.version)
    }
    for artifact in manifest.artifacts {
      try files.write(artifacts[artifact.path] ?? Data(), to: "\(staging)/files/\(artifact.path)")
    }
    try files.write(manifestBytes, to: "\(staging)/manifest.json")
    guard admit(account, attempt, activation) else {
      try? files.remove(staging)
      return .staleActivation
    }
    try audit(manifest: manifest, manifestBytes: manifestBytes, directory: staging, bindings: bindings, account: account, generation: AccountLayout.padded(attempt.raw))
    if haltAt == .verify { throw InstallInterruption() }
    let generation = AccountLayout.padded(attempt.raw)
    try writeJSON(["version": manifest.version.rawValue, "generation": generation], "\(staging)/sealed.json")
    if halt == .sealed || haltAt == .seal { throw InstallInterruption() }
    afterSeal?(staging)
    try audit(manifest: manifest, manifestBytes: manifestBytes, directory: staging, bindings: bindings, account: account, generation: generation)
    let destination = AccountLayout.generation(account, generation)
    try files.rename(staging, to: destination)
    if halt == .renamed { throw InstallInterruption() }
    guard admit(account, attempt, activation) else { return .staleActivation }
    let sequence = allocateSequence(account)
    let record = CommitRecord(
      sequence: sequence,
      generation: generation,
      manifestSHA256: SHA256.hex(of: manifestBytes),
      version: manifest.version,
      grantRevision: grants.revision,
      granted: granted.sorted(),
      profiles: bindings
    )
    try writeJSON(encode(record), AccountLayout.commit(account, sequence))
    try? writeJSON(["sequence": Int(sequence)], AccountLayout.currentPointer(account))
    if halt == .pointed || haltAt == .commit { throw InstallInterruption() }
    if halt == .pruning { throw InstallInterruption() }
    try retain(account)
    if haltAt == .retain { throw InstallInterruption() }
    try? files.remove(AccountLayout.diagnostic(account))
    try? files.remove(AccountLayout.backoff(account))
    try? files.remove(AccountLayout.pause(account))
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
    return .applied
  }

  func pauseAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID) throws -> AttemptWrite {
    guard admit(account, attempt, activation) else { return .superseded }
    try writeJSON(["reason": "unauthorized"], AccountLayout.pause(account))
    try writeDiagnostic(PlanRejection(reason: "unauthorized", updateNeeded: false, backsOff: false), account)
    return .applied
  }

  func discardStaging(account: AccountID, attempt: AttemptID) throws {
    try? files.remove(AccountLayout.staging(account, attempt.raw))
  }

  private func admit(_ account: AccountID, _ attempt: AttemptID, _ activation: UInt64) -> Bool {
    session.token == activation && session.accountID == account && liveAttempt[account.rawValue] == attempt.raw
  }

  private func carriedBindings(account: AccountID, granted: Set<String>) -> [String: ProfileBinding] {
    guard let current = head(account) else { return [:] }
    var bindings: [String: ProfileBinding] = [:]
    for (id, binding) in current.profiles {
      if granted.contains(id), case .document = binding {
        bindings[id] = binding
      } else {
        bindings[id] = .removed
      }
    }
    for id in Set(current.granted).subtracting(granted) {
      bindings[id] = .removed
    }
    return bindings
  }

  private func samePublication(
    account: AccountID,
    manifest: Data,
    version: PlanVersion,
    grants: AccountAuthorization,
    profile: String,
    digest: String?,
    removed: Bool
  ) -> Bool {
    guard let current = head(account), current.version == version, current.manifestSHA256 == SHA256.hex(of: manifest) else {
      return false
    }
    guard current.grantRevision == grants.revision, Set(current.granted) == Set(grants.profileIDs.map(\.rawValue)) else {
      return false
    }
    switch current.profiles[profile] {
    case .removed:
      return removed
    case .document(_, let sha):
      return digest == sha && !removed
    case nil:
      return false
    }
  }

  private func audit(
    manifest: PlanManifest,
    manifestBytes: Data,
    directory: String,
    bindings: [String: ProfileBinding],
    account: AccountID,
    generation: String
  ) throws {
    guard SHA256.hex(of: try files.read("\(directory)/manifest.json")) == SHA256.hex(of: manifestBytes) else {
      throw PlanRejection.unreadable("unreadable-manifest")
    }
    for artifact in manifest.artifacts {
      let data = try files.read("\(directory)/files/\(artifact.path)")
      guard data.count == artifact.byteCount, SHA256.hex(of: data) == artifact.sha256 else {
        throw PlanRejection(reason: "hash-mismatch:\(artifact.key)", updateNeeded: true, backsOff: true)
      }
      try PlanManifestParser.validate(key: artifact.key, data: data)
    }
    for (id, binding) in bindings {
      if case .document(let boundGeneration, let sha) = binding, boundGeneration == generation {
        let data = try files.read("\(directory)/profile/\(AccountLayout.encode(id)).json")
        guard SHA256.hex(of: data) == sha else {
          throw PlanRejection(reason: "unreadable-profile", updateNeeded: true, backsOff: true)
        }
        _ = try ProfileDocumentParser.parse(data)
      }
    }
  }

  private func retain(_ account: AccountID) throws {
    let verified = verifiedCommits(account)
    let kept = Array(verified.prefix(keptCommits))
    var referenced = Set(kept.map(\.generation))
    for record in kept {
      for binding in record.profiles.values {
        if case .document(let generation, _) = binding { referenced.insert(generation) }
      }
    }
    let keptSequences = Set(kept.map(\.sequence))
    for record in verified where !keptSequences.contains(record.sequence) {
      try? files.remove(AccountLayout.commit(account, record.sequence))
      if !referenced.contains(record.generation) {
        try? files.remove(AccountLayout.generation(account, record.generation))
      }
    }
  }

  private func head(_ account: AccountID) -> CommitRecord? {
    verifiedCommits(account).first
  }

  private func verifiedCommits(_ account: AccountID) -> [CommitRecord] {
    let names = (try? files.children(AccountLayout.commits(account))) ?? []
    return names.compactMap { name in
      guard name.hasSuffix(".json"), let record = try? readCommit(account, name), verify(record, account) else { return nil }
      return record
    }.sorted { $0.sequence > $1.sequence }
  }

  private func verify(_ record: CommitRecord, _ account: AccountID) -> Bool {
    let directory = AccountLayout.generation(account, record.generation)
    guard files.exists("\(directory)/sealed.json"),
      let manifestBytes = try? files.read("\(directory)/manifest.json"),
      SHA256.hex(of: manifestBytes) == record.manifestSHA256,
      let manifest = try? PlanManifestParser.parse(manifestBytes),
      manifest.version == record.version
    else { return false }
    for artifact in manifest.artifacts {
      guard let data = try? files.read("\(directory)/files/\(artifact.path)"),
        data.count == artifact.byteCount,
        SHA256.hex(of: data) == artifact.sha256,
        (try? PlanManifestParser.validate(key: artifact.key, data: data)) != nil
      else { return false }
    }
    if !record.granted.allSatisfy({ id in
      if case .removed = record.profiles[id] { return false }
      return true
    }) {
      return false
    }
    for (id, binding) in record.profiles {
      if case .document(let generation, let sha) = binding {
        let path = AccountLayout.profileFile(generationID: generation, account: account, profile: id, removed: false)
        guard let data = try? files.read(path), SHA256.hex(of: data) == sha, (try? ProfileDocumentParser.parse(data)) != nil else {
          return false
        }
      }
    }
    return true
  }

  private func availability(account: AccountID, record: CommitRecord, profile: ProfileID) throws -> ProfileAvailability {
    if !record.granted.contains(profile.rawValue) { return .removed }
    switch record.profiles[profile.rawValue] {
    case .removed:
      return .removed
    case .document(let generation, let sha):
      let path = AccountLayout.profileFile(generationID: generation, account: account, profile: profile.rawValue, removed: false)
      let data = try files.read(path)
      guard SHA256.hex(of: data) == sha else { throw StoreFailure.corrupt }
      return .document(try ProfileDocumentParser.parse(data))
    case nil:
      return .notInstalled
    }
  }

  private func recoverIfNeeded() throws {
    if recovered || !files.protectedStorageAvailable() { return }
    recovered = true
    let names = (try? files.children(AccountLayout.accounts)) ?? []
    for name in names {
      do {
        _ = try? readPointer("accounts/\(name)/current.json")
        try? files.remove("accounts/\(name)/staging")
      }
    }
  }

  private func readPointer(_ relative: String) throws {
    _ = try jsonObject(relative)
  }

  private func loadSession() throws {
    if sessionLoaded { return }
    sessionLoaded = true
    guard files.exists(AccountLayout.session), let object = try? jsonObject(AccountLayout.session) else { return }
    guard let token = JSON.integer(object["token"] ?? NSNull()), token > 0 else { return }
    let account = (object["account"] as? String).flatMap(AccountID.init)
    let profile = (object["profile"] as? String).flatMap(ProfileID.init)
    guard (account == nil) == (profile == nil) else { return }
    session = Activation(token: UInt64(token), accountID: account, profileID: profile)
  }

  private func allocateSequence(_ account: AccountID) -> UInt64 {
    let key = account.rawValue
    let known = nextCommit[key] ?? (((try? files.children(AccountLayout.commits(account))) ?? []).compactMap { name in
      UInt64(name.replacingOccurrences(of: ".json", with: ""))
    }.max() ?? 0)
    let next = known + 1
    nextCommit[key] = next
    return next
  }

  private func readCommit(_ account: AccountID, _ name: String) throws -> CommitRecord? {
    guard let object = try? jsonObject("\(AccountLayout.commits(account))/\(name)"),
      let sequence = JSON.integer(object["sequence"] ?? NSNull()),
      let generation = JSON.string(object["generation"] ?? NSNull()),
      let digest = JSON.string(object["manifestSHA256"] ?? NSNull()),
      let versionText = JSON.string(object["version"] ?? NSNull()),
      let version = PlanVersion(versionText),
      let revision = JSON.string(object["grantRevision"] ?? NSNull()),
      let grantedValues = JSON.array(object["granted"] ?? NSNull()),
      let profiles = JSON.object(object["profiles"] ?? NSNull())
    else { return nil }
    var bindings: [String: ProfileBinding] = [:]
    for (id, value) in profiles {
      guard let entry = JSON.object(value) else { return nil }
      if JSON.boolean(entry["removed"] ?? NSNull()) == true {
        bindings[id] = .removed
      } else if let generation = JSON.string(entry["generation"] ?? NSNull()),
        let sha = JSON.string(entry["sha256"] ?? NSNull())
      {
        bindings[id] = .document(generation: generation, sha256: sha)
      } else {
        return nil
      }
    }
    let granted = grantedValues.compactMap { JSON.string($0) }
    return CommitRecord(
      sequence: UInt64(sequence),
      generation: generation,
      manifestSHA256: digest,
      version: version,
      grantRevision: revision,
      granted: granted,
      profiles: bindings
    )
  }

  private func encode(_ record: CommitRecord) -> [String: Any] {
    var profiles: [String: Any] = [:]
    for (id, binding) in record.profiles {
      switch binding {
      case .removed:
        profiles[id] = ["removed": true]
      case .document(let generation, let sha):
        profiles[id] = ["generation": generation, "sha256": sha]
      }
    }
    return [
      "generation": record.generation,
      "grantRevision": record.grantRevision,
      "granted": record.granted,
      "manifestSHA256": record.manifestSHA256,
      "profiles": profiles,
      "sequence": Int(record.sequence),
      "version": record.version.rawValue,
    ]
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
