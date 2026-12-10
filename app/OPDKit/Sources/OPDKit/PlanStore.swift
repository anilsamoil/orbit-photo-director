import Foundation

/// One sealed plan file per account. Every read verifies that file for the current session.
public actor PlanStore {
  private let files: DirectoryFileRoot
  private let clock: any OPDClock
  private var state = Active()
  private var loaded = false
  private var nextAttempt: UInt64 = 0
  private var live: [String: AttemptID] = [:]
  private var liveRevision: [String: String] = [:]
  private var liveGeneration: [String: UInt64] = [:]
  private var afterSeal: (@Sendable (String) -> Void)?
  private var pendingAccountRemoval: SignOutJob?
  private var staging: [UInt64: String] = [:]

  public init(root: DirectoryFileRoot, clock: any OPDClock) {
    files = root
    self.clock = clock
  }

  public func storageAvailable() -> Bool { files.protectedStorageAvailable() }
  public func now() -> Date { clock.now() }

  func setAfterSeal(_ hook: (@Sendable (String) -> Void)?) { afterSeal = hook }
  func currentAttempt(for account: AccountID) -> AttemptID? { live[account.rawValue] }
  func stagingPath(_ attempt: AttemptID) -> String? { staging[attempt.raw] }

  public func activation() throws -> Activation {
    try load()
    ensureToken()
    guard ActivationTokens.shared.owns(state.token, store) else { throw StoreFailure.io("activation") }
    return Activation(token: state.token, accountID: state.accountID, profileID: state.profileID)
  }

  @discardableResult
  public func setActiveSession(account: AccountID, profile: ProfileID, revision: String) throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try load()
    try requireRevision(revision)
    try finishAccountRemoval()
    let generation = try withAuth(account) { try advance(account, profile: profile, revision: revision) }
    let next = ActivationTokens.shared.issue(store)
    ActivationTokens.shared.revoke(state.token)
    state = Active(token: next, accountID: account, profileID: profile, revision: revision, removed: false, generation: generation)
    if try files.exists(AccountLayout.pause(account)) { try? files.remove(AccountLayout.pause(account)) }
    if try files.exists(AccountLayout.backoff(account)) { try? files.remove(AccountLayout.backoff(account)) }
    return Activation(token: state.token, accountID: account, profileID: profile)
  }

  public func setOwnProfiles(_ revisions: [ProfileID: String], activation: UInt64) throws {
    try load()
    guard owns(activation), let profile = state.profileID, let account = state.accountID else {
      throw StoreFailure.io("activation")
    }
    for value in revisions.values { try requireRevision(value) }
    let reconciled = try withAuth(account) { try reconcile(account, grants: revisions) }
    guard let entry = reconciled.profiles[profile.rawValue] else {
      state.removed = true
      rotateToken()
      return
    }
    let changed = entry.revision != state.revision || entry.removed != state.removed
    state.revision = entry.revision
    state.removed = entry.removed
    state.generation = reconciled.generation
    if changed {
      rotateToken()
      if !entry.removed { try clearHold(account) }
    }
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    try load()
    releaseAllStaging()
    live.removeAll()
    liveRevision.removeAll()
    if let account = state.accountID, pendingAccountRemoval == nil {
      pendingAccountRemoval = SignOutJob(
        account: account.rawValue,
        source: AccountLayout.accountDirectory(account),
        destination: AccountLayout.trashEntry(UUID().uuidString.lowercased()),
        marker: UUID().uuidString.lowercased(),
        phase: "pending"
      )
    }
    rotateToken()
    state = Active(token: state.token)
    try finishAccountRemoval()
    return Activation(token: state.token, accountID: nil, profileID: nil)
  }

  private func finishAccountRemoval() throws {
    guard let pending = pendingAccountRemoval, let account = AccountID(pending.account) else { return }
    try withAuth(account) {
      try retry("sign-out") {
        var job = try readSignOut(account) ?? pending
        guard job.account == pending.account else { return }
        if job.phase == "pending" {
          try closeGeneration(account)
          try writeSignOut(job)
          if try files.exists(job.source), try !files.exists(job.destination), try !files.exists("\(job.source)/.signout") {
            try files.write(Data(job.marker.utf8), to: "\(job.source)/.signout")
          }
          var renamed = false
          if try files.exists(job.source), try signOutMarkerMatches(job) {
            try files.rename(job.source, to: job.destination)
            renamed = true
          }
          let destinationExists = try files.exists(job.destination)
          if renamed || destinationExists {
            job.phase = "renamed"
            try writeSignOut(job)
          } else {
            if try files.exists(AccountLayout.signOutRecord(account)) { try files.remove(AccountLayout.signOutRecord(account)) }
            pendingAccountRemoval = nil
            return
          }
        }
        if job.phase == "renamed" {
          if try files.exists(AccountLayout.accounts) { try files.syncParent(of: job.source) }
          if try files.exists(job.destination) { try files.syncParent(of: job.destination) }
          job.phase = "barriers"
          try writeSignOut(job)
        }
        if job.phase == "barriers" {
          if try files.exists(job.destination) {
            try files.remove(job.destination)
            if try files.exists(job.destination) { throw StoreFailure.io("sign-out") }
          }
          if try files.exists(AccountLayout.signOutRecord(account)) { try files.remove(AccountLayout.signOutRecord(account)) }
          try files.syncParent(of: AccountLayout.signOutRecord(account))
        }
      }
    }
    pendingAccountRemoval = nil
  }

  public func versionFloor(for account: AccountID, activation: UInt64) throws -> PlanVersion? {
    guard try readable(activation, account: account) else { return nil }
    switch try accountFile(account) {
    case .valid(let snapshot, _):
      return snapshot.floor
    case .invalid(let floor, _, _, _):
      return floor
    case .absent, .ioError:
      return nil
    }
  }

  public func readPlan(for account: AccountID, activation: UInt64) throws -> PlanPair? {
    guard try readable(activation, account: account) else { return nil }
    guard let snapshot = try currentPlan(account) else { return nil }
    return describedPair(snapshot)
  }

  public func retainedVersions(for account: AccountID, activation: UInt64) throws -> [PlanVersion] {
    guard let plan = try readPlan(for: account, activation: activation)?.plan else { return [] }
    return [plan.version]
  }

  public func profile(account: AccountID, profile: ProfileID, activation: UInt64) throws -> ProfileAvailability {
    guard try readable(activation, account: account), state.profileID == profile else { return .notInstalled }
    guard let snapshot = try currentPlan(account), snapshot.profile == profile else { return .notInstalled }
    return .document(try ProfileDocumentParser.parse(snapshot.profileBody, profile: profile))
  }

  public func servingSnapshot(activation: UInt64) throws -> ServingSnapshot? {
    if !owns(activation) { throw StoreFailure.io("activation") }
    guard let account = state.accountID, let profileID = state.profileID else { return nil }
    guard let snapshot = try currentPlan(account) else { return nil }
    let pair = describedPair(snapshot)
    return ServingSnapshot(
      activation: state.token,
      accountID: account,
      profileID: profileID,
      plan: pair.plan,
      profile: .document(try ProfileDocumentParser.parse(snapshot.profileBody, profile: profileID))
    )
  }

  public func diagnostic(for account: AccountID, activation: UInt64) throws -> PlanDiagnostic? {
    guard try readable(activation, account: account), let profile = state.profileID, !state.removed else { return nil }
    if case .invalid(_, let reason, let sealedProfile, let sealedRevision) = try accountFile(account),
      let reason, sealedProfile == profile, sealedRevision == state.revision {
      return PlanDiagnostic(
        accountID: account,
        profileID: profile,
        revision: state.revision,
        reason: reason,
        updateNeeded: true,
        recordedAt: clock.now()
      )
    }
    guard try files.exists(AccountLayout.diagnostic(account)) else { return nil }
    guard let object = try? jsonObject(AccountLayout.diagnostic(account)),
      let reason = JSON.string(object["reason"] ?? NSNull()),
      let updateNeeded = JSON.boolean(object["updateNeeded"] ?? NSNull()),
      let recorded = JSON.integer(object["recordedAt"] ?? NSNull())
    else { return nil }
    guard let recordedProfile = JSON.string(object["profile"] ?? NSNull()).flatMap(ProfileID.init),
      recordedProfile == profile,
      JSON.string(object["revision"] ?? NSNull()) == state.revision
    else { return nil }
    return PlanDiagnostic(
      accountID: account,
      profileID: profile,
      revision: state.revision,
      reason: reason,
      updateNeeded: updateNeeded,
      recordedAt: Date(timeIntervalSince1970: TimeInterval(recorded) / 1000)
    )
  }

  func admitSync() throws -> Admission {
    guard files.protectedStorageAvailable() else { return .deferred }
    try load()
    guard let account = state.accountID, let profile = state.profileID else { return .noSession }
    guard !state.revision.isEmpty else { return .noSession }
    if (try? files.exists(AccountLayout.pause(account))) == true { return .paused(state.token) }
    if let until = try? backoffUntil(account), clock.now() < until { return .backedOff(until, state.token) }
    switch try authorization(account, profile: profile, revision: state.revision, generation: state.generation) {
    case .unavailable:
      return .deferred
    case .closed:
      return .noSession
    case .allowed, .baseline:
      break
    }
    sweepLooseTemps(account)
    let revision = state.revision
    liveGeneration[account.rawValue] = state.generation
    nextAttempt += 1
    let attempt = AttemptID(raw: nextAttempt, id: UUID().uuidString.lowercased())
    let path = "\(AccountLayout.accountDirectory(account))/\(AccountLayout.hiddenTemp())"
    LiveTemps.shared.claim(path, store)
    staging[attempt.raw] = path
    live[account.rawValue] = attempt
    liveRevision[account.rawValue] = revision
    return .started(attempt, state.token, account, profile, revision)
  }

  func publish(
    attempt: AttemptID,
    activation: UInt64,
    account: AccountID,
    profile: ProfileID,
    revision: String,
    manifestBytes: Data,
    artifacts: [String: Data],
    profileBody: Data
  ) throws -> CommitEffect {
    guard admit(account, attempt, activation) else {
      releaseStaging(attempt)
      return .staleActivation
    }
    if state.revision != revision || state.removed {
      releaseStaging(attempt)
      return .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
    }
    let manifest: PlanManifest
    do { manifest = try PlanManifestParser.parse(manifestBytes) }
    catch let rejection as PlanRejection { return .rejected(rejection) }
    if manifest.artifacts.contains(where: { PlanManifestParser.profileOwner($0.key).map { $0 != profile.rawValue } ?? false }) {
      return .rejected(PlanRejection(reason: "private-profile", updateNeeded: true, backsOff: false))
    }
    var bodies: [(String, Data)] = []
    for artifact in manifest.artifacts {
      guard let body = artifacts[artifact.path] else { return .rejected(PlanRejection.missing("artifacts.\(artifact.key)")) }
      if AccountLayout.containsNUL(artifact.path) { return .rejected(PlanRejection.unreadable("nul")) }
      guard body.count == artifact.byteCount, body.count <= PlanLimits.maxFileBytes, SHA256.hex(of: body) == artifact.sha256 else {
        let reason = body.count == artifact.byteCount ? "hash-mismatch:\(artifact.key)" : "size-mismatch:\(artifact.key)"
        return .rejected(PlanRejection(reason: reason, updateNeeded: true, backsOff: true))
      }
      try PlanManifestParser.validate(key: artifact.key, data: body)
      bodies.append((artifact.path, body))
    }
    let parsed = try ProfileDocumentParser.parse(profileBody, profile: profile)
    let payload = PlanCodec.payload(manifest: manifestBytes, profile: parsed.bytes, artifacts: bodies)
    var effect: CommitEffect = .staleActivation
    do {
    try withAuth(account) {
      guard admit(account, attempt, activation) else {
        releaseStaging(attempt)
        effect = .staleActivation
        return
      }
      let admitted = liveGeneration[account.rawValue] ?? 0
      let view = try authorization(account, profile: profile, revision: revision, generation: admitted)
      guard liveGeneration[account.rawValue] == (try? loadedGeneration(account)), view == .allowed || view == .baseline
      else {
        releaseStaging(attempt)
        effect = .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
        return
      }
      guard admit(account, attempt, activation), state.revision == revision, !state.removed else {
        releaseStaging(attempt)
        effect = state.revision == revision ? .staleActivation : .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
        return
      }
      let observed = try accountFile(account)
      let floor: PlanVersion
      let allowEqual: Bool
      switch observed {
      case .absent:
        floor = manifest.version
        allowEqual = false
      case .valid(let current, _):
        if manifest.version < current.floor {
          effect = .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
          return
        }
        floor = manifest.version > current.floor ? manifest.version : current.floor
        allowEqual = manifest.version == current.manifest.version
      case .invalid(let known, _, _, _):
        guard let known, manifest.version > known else {
          effect = .rejected(PlanRejection(reason: "invalid-plan", updateNeeded: true, backsOff: false))
          return
        }
        floor = manifest.version
        allowEqual = false
      case .ioError:
        effect = .rejected(PlanRejection(reason: "invalid-plan", updateNeeded: true, backsOff: false))
        return
      }
      let sealed = try PlanCodec.file(
        account: account.rawValue,
        profile: profile.rawValue,
        revision: revision,
        removals: [],
        floor: floor.rawValue,
        payload: payload
      )
      if case .valid(_, let bytes) = observed, bytes == sealed {
        try files.syncParent(of: AccountLayout.planFile(account))
        try retireBaseline(account, profile: profile, revision: revision)
        finishAttempt(account, attempt)
        try? files.remove(AccountLayout.diagnostic(account))
        try? files.remove(AccountLayout.backoff(account))
        effect = .unchanged(manifest.version)
        return
      }
      if case .valid(let current, _) = observed, manifest.version <= current.floor, !allowEqual {
        effect = .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
        return
      }
      if case .valid(let current, _) = observed, allowEqual, manifest.version < current.floor {
        effect = .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
        return
      }
      let temp = staging[attempt.raw] ?? "\(AccountLayout.accountDirectory(account))/\(AccountLayout.hiddenTemp())"
      LiveTemps.shared.claim(temp, store)
      staging[attempt.raw] = temp
      try files.writeInPlace(sealed, to: temp, maximumBytes: PlanLimits.encodedBytes)
      afterSeal?(temp)
      guard try files.read(temp, maximumBytes: PlanLimits.encodedBytes) == sealed else {
        releaseStaging(attempt)
        effect = .rejected(PlanRejection(reason: "hash-mismatch:plan", updateNeeded: true, backsOff: true))
        return
      }
      guard admit(account, attempt, activation), state.revision == revision else {
        releaseStaging(attempt)
        effect = state.revision == revision ? .staleActivation : .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
        return
      }
      try files.renameOver(temp, onto: AccountLayout.planFile(account))
      LiveTemps.shared.release(temp, store)
      staging[attempt.raw] = nil
      try retireBaseline(account, profile: profile, revision: revision)
      finishAttempt(account, attempt)
      try? files.remove(AccountLayout.diagnostic(account))
      try? files.remove(AccountLayout.backoff(account))
      try? files.remove(AccountLayout.pause(account))
      effect = .installed(manifest.version)
    }
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "access" {
        releaseStaging(attempt)
        return .rejected(PlanRejection(reason: "invalid-plan", updateNeeded: true, backsOff: false))
      }
      throw error
    }
    return effect
  }

  func failAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID, _ rejection: PlanRejection) throws -> AttemptWrite {
    guard admit(account, attempt, activation), liveRevision[account.rawValue] == state.revision, !state.removed else {
      releaseStaging(attempt)
      return .superseded
    }
    releaseStaging(attempt)
    if rejection.reason.hasPrefix("missing-field:") {
      try? withAuth(account) {
        try recordBaseline(account, profile: state.profileID, revision: state.revision, reason: rejection.reason)
      }
    }
    try writeDiagnostic(rejection, account)
    if rejection.backsOff { try writeBackoff(account) }
    finishAttempt(account, attempt)
    return .applied
  }

  func pauseAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID) throws -> AttemptWrite {
    guard admit(account, attempt, activation), liveRevision[account.rawValue] == state.revision, !state.removed else {
      releaseStaging(attempt)
      return .superseded
    }
    releaseStaging(attempt)
    try writeJSON(["reason": "unauthorized"], AccountLayout.pause(account))
    try writeDiagnostic(PlanRejection(reason: "unauthorized", updateNeeded: false, backsOff: false), account)
    finishAttempt(account, attempt)
    return .applied
  }

  func discardAttempt(account: AccountID, attempt: AttemptID) {
    _ = account
    releaseStaging(attempt)
  }

  private var store: ObjectIdentifier { ObjectIdentifier(self) }

  private func ensureToken() {
    if state.token == 0 || !ActivationTokens.shared.owns(state.token, store) {
      state.token = ActivationTokens.shared.issue(store)
    }
  }

  private func owns(_ activation: UInt64) -> Bool {
    state.token == activation && ActivationTokens.shared.owns(activation, store)
  }

  private func rotateToken() {
    let next = ActivationTokens.shared.issue(store)
    ActivationTokens.shared.revoke(state.token)
    state.token = next
  }

  private func readable(_ activation: UInt64, account: AccountID) throws -> Bool {
    if !owns(activation) { throw StoreFailure.io("activation") }
    return state.accountID == account && state.profileID != nil
  }

  private func currentPlan(_ account: AccountID) throws -> Snapshot? {
    guard state.accountID == account, let profile = state.profileID, state.revision.isEmpty == false else {
      return nil
    }
    guard case .allowed = try authorization(account, profile: profile, revision: state.revision, generation: state.generation) else {
      return nil
    }
    guard case .valid(let snapshot, _) = try accountFile(account) else { return nil }
    guard snapshot.profile == profile, snapshot.revision == state.revision else { return nil }
    guard case .allowed = try authorization(account, profile: profile, revision: state.revision, generation: state.generation) else {
      return nil
    }
    return snapshot
  }

  private func accountFile(_ account: AccountID) throws -> AccountFile {
    let path = AccountLayout.planFile(account)
    do {
      guard try files.exists(path) else { return .absent }
      let data = try files.read(path, maximumBytes: PlanLimits.encodedBytes)
      switch PlanCodec.inspect(data, account: account) {
      case .valid(let snapshot):
        return .valid(snapshot, data)
      case .invalid(let floor, let reason, let profile, let revision):
        return .invalid(floor: floor, reason: reason, profile: profile, revision: revision)
      }
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "not-regular" || reason == "symlink" || reason == "notdir" {
        return .invalid(floor: nil, reason: nil, profile: nil, revision: nil)
      }
      return .ioError
    }
  }

  private func clearHold(_ account: AccountID) throws {
    if try files.exists(AccountLayout.pause(account)) { try files.remove(AccountLayout.pause(account)) }
    if try files.exists(AccountLayout.backoff(account)) { try files.remove(AccountLayout.backoff(account)) }
  }

  private func describedPair(_ snapshot: Snapshot) -> PlanPair {
    var artifacts: [String: Data] = [:]
    for artifact in snapshot.manifest.artifacts {
      if let owner = PlanManifestParser.profileOwner(artifact.key), owner != snapshot.profile.rawValue { continue }
      guard let data = snapshot.artifacts[artifact.path] else { continue }
      artifacts[artifact.key] = data
    }
    return PlanPair(plan: described(snapshot), artifacts: artifacts)
  }

  private func described(_ snapshot: Snapshot) -> InstalledPlan {
    var hashes: [String: String] = [:]
    for artifact in snapshot.manifest.artifacts {
      if let owner = PlanManifestParser.profileOwner(artifact.key), owner != snapshot.profile.rawValue { continue }
      hashes[artifact.key] = artifact.sha256
    }
    return InstalledPlan(
      version: snapshot.manifest.version,
      generatedAt: snapshot.manifest.generatedAt,
      tleEpoch: snapshot.manifest.tleEpoch,
      artifactSHA256: hashes,
      manifestBytes: projectedManifest(snapshot.manifestBytes, profile: snapshot.profile)
    )
  }

  private func retry(_ reason: String, _ body: () throws -> Void) throws {
    var last = StoreFailure.io(reason)
    for _ in 0..<3 {
      do {
        try body()
        return
      } catch let error as StoreFailure {
        last = error
      } catch {
        last = StoreFailure.io(reason)
      }
    }
    throw last
  }

  private func sweepLooseTemps(_ account: AccountID) {
    sweepRegularTemps(in: AccountLayout.accountDirectory(account))
    sweepRegularTemps(in: AccountLayout.trashDirectory)
    sweepRegularTemps(in: AccountLayout.outboxDirectory(account: account))
  }

  private func sweepRegularTemps(in directory: String) {
    guard (try? files.exists(directory)) == true else { return }
    for name in (try? files.children(directory)) ?? [] where AccountLayout.isHiddenTemp(name) {
      let path = "\(directory)/\(name)"
      if LiveTemps.shared.isLive(path) { continue }
      try? files.unlinkRegularFile(path)
    }
  }

  private func load() throws {
    if loaded { return }
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    loaded = true
  }

  private func requireRevision(_ revision: String) throws {
    if revision.isEmpty || AccountLayout.containsNUL(revision) { throw StoreFailure.io("revision") }
  }

  private func admit(_ account: AccountID, _ attempt: AttemptID, _ activation: UInt64) -> Bool {
    state.token == activation && state.accountID == account && live[account.rawValue] == attempt
  }

  private func finishAttempt(_ account: AccountID, _ attempt: AttemptID) {
    if live[account.rawValue]?.raw == attempt.raw {
      live[account.rawValue] = nil
      liveRevision[account.rawValue] = nil
    }
  }

  private func backoffUntil(_ account: AccountID) throws -> Date? {
    guard try files.exists(AccountLayout.backoff(account)) else { return nil }
    guard let object = try? jsonObject(AccountLayout.backoff(account)),
      let millis = JSON.integer(object["nextAttemptAt"] ?? NSNull())
    else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(millis) / 1000)
  }

  private func writeBackoff(_ account: AccountID) throws {
    let count = ((try? jsonObject(AccountLayout.backoff(account))).flatMap { JSON.integer($0["failureCount"] ?? NSNull()) } ?? 0) + 1
    let delay = min(900, 30 * (1 << min(count - 1, 5)))
    let until = clock.now().addingTimeInterval(TimeInterval(delay))
    try writeJSON(["failureCount": count, "nextAttemptAt": Int(until.timeIntervalSince1970 * 1000)], AccountLayout.backoff(account))
  }

  private func writeDiagnostic(_ rejection: PlanRejection, _ account: AccountID) throws {
    let millis = Int(clock.now().timeIntervalSince1970 * 1000)
    let reason = rejection.reason.contains("profiles/") ? "private-profile" : rejection.reason
    var object: [String: Any] = ["reason": reason, "updateNeeded": rejection.updateNeeded, "recordedAt": millis]
    if let profile = state.profileID {
      object["profile"] = profile.rawValue
      object["revision"] = state.revision
    }
    try writeJSON(object, AccountLayout.diagnostic(account))
  }

  private func jsonObject(_ relative: String) throws -> [String: Any] {
    let data = try files.read(relative, maximumBytes: PlanLimits.maxFileBytes)
    guard let object = try JSON.object(JSON.value(from: data)) else { throw StoreFailure.corrupt }
    return object
  }

  private func writeJSON(_ object: Any, _ relative: String) throws {
    try files.write(try JSON.data(from: object), to: relative)
  }

  private func releaseStaging(_ attempt: AttemptID) {
    guard let path = staging[attempt.raw] else { return }
    staging[attempt.raw] = nil
    LiveTemps.shared.release(path, store)
    try? files.unlinkRegularFile(path)
  }

  private func releaseAllStaging() {
    for attempt in Array(staging.keys) { releaseStaging(AttemptID(raw: attempt, id: "")) }
  }

  private func withAuth<T>(_ account: AccountID, _ body: () throws -> T) throws -> T {
    var result: Result<T, Error>?
    try files.withFileLock(AccountLayout.authorizationLock(account)) {
      result = Result { try body() }
    }
    switch result {
    case .success(let value):
      return value
    case .failure(let error):
      throw error
    case nil:
      throw StoreFailure.io("lock")
    }
  }

  private func authorization(
    _ account: AccountID,
    profile: ProfileID,
    revision: String,
    generation: UInt64
  ) throws -> AuthView {
    switch try loadAuth(account) {
    case .unavailable:
      return .unavailable
    case .absent, .unreadable:
      return .baseline
    case .ready(let auth):
      guard auth.generation == generation, let entry = auth.profiles[profile.rawValue], !entry.removed, entry.revision == revision else {
        return .closed
      }
      if entry.baseline != nil, entry.baselineRevision == revision { return .baseline }
      return .allowed
    }
  }

  private func advance(_ account: AccountID, profile: ProfileID, revision: String) throws -> UInt64 {
    switch try loadAuth(account) {
    case .unavailable:
      throw StoreFailure.io("read")
    case .unreadable:
      return state.generation
    case .absent:
      let created = AccountAuth(
        generation: 1,
        profiles: [profile.rawValue: ProfileAuth(revision: revision, removed: false, baseline: nil, baselineRevision: nil)]
      )
      try writeAuth(account, created)
      return created.generation
    case .ready(var auth):
      var entry = auth.profiles[profile.rawValue]
        ?? ProfileAuth(revision: revision, removed: false, baseline: nil, baselineRevision: nil)
      if revisionNewer(revision, than: entry.revision) {
        entry.revision = revision
        entry.removed = false
        entry.baseline = nil
        entry.baselineRevision = nil
      }
      auth.profiles[profile.rawValue] = entry
      try writeAuth(account, auth)
      return auth.generation
    }
  }

  private func reconcile(_ account: AccountID, grants: [ProfileID: String]) throws -> AccountAuth {
    let granted = Dictionary(uniqueKeysWithValues: grants.map { ($0.key.rawValue, $0.value) })
    switch try loadAuth(account) {
    case .unavailable:
      throw StoreFailure.io("read")
    case .unreadable:
      throw StoreFailure.corrupt
    case .absent:
      var created = AccountAuth(generation: 1, profiles: [:])
      for (name, revision) in granted {
        created.profiles[name] = ProfileAuth(revision: revision, removed: false, baseline: nil, baselineRevision: nil)
      }
      try writeAuth(account, created)
      return created
    case .ready(var auth):
      for name in auth.profiles.keys where granted[name] == nil {
        auth.profiles[name]?.removed = true
      }
      for (name, revision) in granted {
        var entry = auth.profiles[name]
          ?? ProfileAuth(revision: revision, removed: false, baseline: nil, baselineRevision: nil)
        if auth.profiles[name] == nil || revisionNewer(revision, than: entry.revision) {
          entry.revision = revision
          entry.removed = false
          entry.baseline = nil
          entry.baselineRevision = nil
        }
        auth.profiles[name] = entry
      }
      try writeAuth(account, auth)
      return auth
    }
  }

  private func closeGeneration(_ account: AccountID) throws {
    switch try loadAuth(account) {
    case .ready(var auth):
      auth.generation += 1
      try writeAuth(account, auth)
    case .absent, .unreadable, .unavailable:
      break
    }
  }

  private func loadedGeneration(_ account: AccountID) throws -> UInt64? {
    guard case .ready(let auth) = try loadAuth(account) else { return nil }
    return auth.generation
  }

  private func recordBaseline(_ account: AccountID, profile: ProfileID?, revision: String, reason: String) throws {
    guard let profile, case .ready(var auth) = try loadAuth(account) else { return }
    guard var entry = auth.profiles[profile.rawValue], entry.revision == revision else { return }
    entry.baseline = reason
    entry.baselineRevision = revision
    auth.profiles[profile.rawValue] = entry
    try writeAuth(account, auth)
  }

  private func retireBaseline(_ account: AccountID, profile: ProfileID, revision: String) throws {
    guard case .ready(var auth) = try loadAuth(account) else { return }
    guard var entry = auth.profiles[profile.rawValue], entry.revision == revision else { return }
    entry.baseline = nil
    entry.baselineRevision = nil
    auth.profiles[profile.rawValue] = entry
    try writeAuth(account, auth)
  }

  private func loadAuth(_ account: AccountID) throws -> AuthLoad {
    let path = AccountLayout.authorizationRecord(account)
    do {
      guard try files.exists(path) else { return .absent }
      let data = try files.read(path, maximumBytes: PlanLimits.maxFileBytes)
      guard let auth = AccountAuth(data) else { return .unreadable }
      return .ready(auth)
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "missing" || reason.hasPrefix("missing") { return .absent }
      return .unavailable
    } catch {
      return .unavailable
    }
  }

  private func writeAuth(_ account: AccountID, _ auth: AccountAuth) throws {
    try writeJSON(auth.object(), AccountLayout.authorizationRecord(account))
  }

  private func revisionNewer(_ selected: String, than baseline: String) -> Bool {
    if let next = Int(selected), let previous = Int(baseline) { return next > previous }
    return false
  }

  private func projectedManifest(_ data: Data, profile: ProfileID) -> Data {
    guard var object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      var artifacts = object["artifacts"] as? [String: Any]
    else { return data }
    var kept: [String: Any] = [:]
    for (key, value) in artifacts {
      if key == "profiles" {
        if let profiles = value as? [String: Any], let mine = profiles[profile.rawValue] {
          kept["profiles"] = [profile.rawValue: mine]
        }
        continue
      }
      if let owner = PlanManifestParser.profileOwner(key), owner != profile.rawValue { continue }
      kept[key] = value
    }
    artifacts = kept
    object["artifacts"] = kept
    return (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? data
  }

  private func signOutMarkerMatches(_ job: SignOutJob) throws -> Bool {
    let path = "\(job.source)/.signout"
    guard try files.exists(path) else { return false }
    return String(decoding: try files.read(path, maximumBytes: 80), as: UTF8.self) == job.marker
  }

  private func writeSignOut(_ job: SignOutJob) throws {
    guard let account = AccountID(job.account) else { throw StoreFailure.io("sign-out") }
    try writeJSON(
      [
        "account": job.account,
        "source": job.source,
        "destination": job.destination,
        "marker": job.marker,
        "phase": job.phase,
      ],
      AccountLayout.signOutRecord(account)
    )
  }

  private func readSignOut(_ account: AccountID) throws -> SignOutJob? {
    let path = AccountLayout.signOutRecord(account)
    guard try files.exists(path) else { return nil }
    guard let object = try? jsonObject(path),
      let recorded = JSON.string(object["account"] ?? NSNull()), recorded == account.rawValue,
      let source = JSON.string(object["source"] ?? NSNull()),
      let destination = JSON.string(object["destination"] ?? NSNull()),
      let marker = JSON.string(object["marker"] ?? NSNull()),
      let phase = JSON.string(object["phase"] ?? NSNull())
    else { return nil }
    return SignOutJob(account: recorded, source: source, destination: destination, marker: marker, phase: phase)
  }
}


private struct Active {
  var token: UInt64 = 0
  var accountID: AccountID?
  var profileID: ProfileID?
  var revision: String = ""
  var removed = false
  var generation: UInt64 = 0
}

enum SealRead {
  case valid(Snapshot)
  case invalid(floor: PlanVersion?, reason: String?, profile: ProfileID?, revision: String?)
}

private enum AuthView: Equatable {
  case allowed
  case baseline
  case closed
  case unavailable
}

private enum AuthLoad {
  case absent
  case ready(AccountAuth)
  case unreadable
  case unavailable
}

struct ProfileAuth {
  var revision: String
  var removed: Bool
  var baseline: String?
  var baselineRevision: String?
}

struct AccountAuth {
  var generation: UInt64
  var profiles: [String: ProfileAuth]

  func object() -> [String: Any] {
    var encoded: [String: Any] = [:]
    for (name, entry) in profiles {
      var value: [String: Any] = ["revision": entry.revision, "removed": entry.removed]
      if let baseline = entry.baseline, let at = entry.baselineRevision {
        value["baseline"] = baseline
        value["baselineRevision"] = at
      }
      encoded[name] = value
    }
    return ["generation": Int(generation), "profiles": encoded]
  }

  init(generation: UInt64, profiles: [String: ProfileAuth]) {
    self.generation = generation
    self.profiles = profiles
  }

  init?(_ data: Data) {
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let generation = JSON.integer(object["generation"] ?? NSNull()), generation >= 0,
      let profiles = object["profiles"] as? [String: Any]
    else { return nil }
    var decoded: [String: ProfileAuth] = [:]
    for (name, value) in profiles {
      guard let entry = value as? [String: Any],
        let revision = JSON.string(entry["revision"] ?? NSNull()),
        let removed = entry["removed"] as? Bool
      else { return nil }
      let baseline = JSON.string(entry["baseline"] ?? NSNull())
      let baselineRevision = JSON.string(entry["baselineRevision"] ?? NSNull())
      if (baseline == nil) != (baselineRevision == nil) { return nil }
      decoded[name] = ProfileAuth(
        revision: revision,
        removed: removed,
        baseline: baseline,
        baselineRevision: baselineRevision
      )
    }
    self.generation = UInt64(generation)
    self.profiles = decoded
  }
}

struct SignOutJob: Equatable {
  var account: String
  var source: String
  var destination: String
  var marker: String
  var phase: String
}

final class ActivationTokens: @unchecked Sendable {
  static let shared = ActivationTokens()
  private let lock = NSLock()
  private var next: UInt64 = 1
  private var owners: [UInt64: ObjectIdentifier] = [:]

  func issue(_ store: ObjectIdentifier) -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    let token = next
    next &+= 1
    if next == 0 { next = 1 }
    owners[token] = store
    return token
  }

  func revoke(_ token: UInt64) {
    lock.lock()
    defer { lock.unlock() }
    owners[token] = nil
  }

  func owns(_ token: UInt64, _ store: ObjectIdentifier) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return owners[token] == store
  }
}

final class LiveTemps: @unchecked Sendable {
  static let shared = LiveTemps()
  private final class Anchor: Sendable {}
  private static let anchor = Anchor()
  static var writer: ObjectIdentifier { ObjectIdentifier(anchor) }
  private let lock = NSLock()
  private var owners: [String: ObjectIdentifier] = [:]

  func claim(_ path: String, _ store: ObjectIdentifier) {
    lock.lock()
    defer { lock.unlock() }
    owners[path] = store
  }

  func release(_ path: String, _ store: ObjectIdentifier) {
    lock.lock()
    defer { lock.unlock() }
    if owners[path] == store { owners[path] = nil }
  }

  func isLive(_ path: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return owners[path] != nil
  }
}

enum AccountFile {
  case absent
  case valid(Snapshot, Data)
  case invalid(floor: PlanVersion?, reason: String?, profile: ProfileID?, revision: String?)
  case ioError
}

struct Snapshot {
  var profile: ProfileID
  var revision: String
  var floor: PlanVersion
  var manifest: PlanManifest
  var manifestBytes: Data
  var artifacts: [String: Data]
  var profileBody: Data
}

enum PlanCodec {
  static func payload(manifest: Data, profile: Data, artifacts: [(String, Data)]) -> Data {
    var out = Data()
    append(&out, manifest)
    append(&out, profile)
    var count = Data()
    put(&count, UInt32(artifacts.count))
    out.append(count)
    for (path, body) in artifacts.sorted(by: { $0.0 < $1.0 }) {
      append(&out, Data(path.utf8))
      append(&out, body)
    }
    return out
  }

  static func file(
    account: String,
    profile: String,
    revision: String,
    removals: [String],
    floor: String,
    payload: Data
  ) throws -> Data {
    var body = Data()
    append(&body, Data(account.utf8))
    append(&body, Data(profile.utf8))
    append(&body, Data(revision.utf8))
    var listed = Data()
    put(&listed, UInt32(removals.count))
    body.append(listed)
    for removal in removals { append(&body, Data(removal.utf8)) }
    append(&body, Data(floor.utf8))
    append(&body, payload)
    let magic = Data("OPD1".utf8)
    let digest = SHA256.digest(magic + body)
    guard digest.count == 32 else { throw StoreFailure.corrupt }
    var out = magic
    out.append(contentsOf: digest)
    out.append(body)
    return out
  }

  static func decode(_ data: Data, account: AccountID) throws -> Snapshot? {
    if case .valid(let snapshot) = inspect(data, account: account) { return snapshot }
    return nil
  }

  static func inspect(_ data: Data, account: AccountID) -> SealRead {
    guard data.count >= 36 else { return .invalid(floor: nil, reason: nil, profile: nil, revision: nil) }
    let magic = Data(data.prefix(4))
    guard magic == Data("OPD1".utf8) else { return .invalid(floor: nil, reason: nil, profile: nil, revision: nil) }
    let sealBytes = data.subdata(in: 4..<36)
    let body = data.subdata(in: 36..<data.count)
    guard SHA256.digest(magic + body) == [UInt8](sealBytes) else {
      return .invalid(floor: nil, reason: nil, profile: nil, revision: nil)
    }
    do {
      var cursor = Cursor(body)
      let owner = try cursor.string()
      let profileName = try cursor.string()
      let revision = try cursor.string()
      let removalCount = try cursor.u32()
      var removals: [String] = []
      for _ in 0..<removalCount { removals.append(try cursor.string()) }
      let floorText = try cursor.string()
      let floor = PlanVersion(floorText)
      let profile = ProfileID(profileName)
      guard owner == account.rawValue, !revision.isEmpty, !AccountLayout.containsNUL(revision), let profile, let floor else {
        return .invalid(floor: nil, reason: nil, profile: nil, revision: nil)
      }
      let payload: Data
      do {
        payload = try cursor.block()
      } catch {
        return .invalid(floor: floor, reason: nil, profile: profile, revision: revision)
      }
      guard cursor.finished else {
        return .invalid(floor: floor, reason: nil, profile: profile, revision: revision)
      }
      if removals.contains(profile.rawValue) {
        return .invalid(floor: floor, reason: "removed", profile: profile, revision: revision)
      }
      let payloadCursorStart = payload
      var payloadCursor = Cursor(payloadCursorStart)
      let manifestBytes: Data
      let profileBody: Data
      do {
        manifestBytes = try payloadCursor.block()
        profileBody = try payloadCursor.block()
      } catch {
        return .invalid(floor: floor, reason: nil, profile: profile, revision: revision)
      }
      let manifest: PlanManifest
      do {
        manifest = try PlanManifestParser.parse(manifestBytes)
      } catch let rejection as PlanRejection {
        return .invalid(floor: floor, reason: rejection.reason, profile: profile, revision: revision)
      }
      if manifest.version != floor {
        let recovery = manifest.version > floor ? manifest.version : floor
        return .invalid(floor: recovery, reason: "floor", profile: profile, revision: revision)
      }
      let count: Int
      var artifacts: [String: Data] = [:]
      do {
        count = try payloadCursor.u32()
        for _ in 0..<count {
          let path = try payloadCursor.string()
          let bytes = try payloadCursor.block()
          artifacts[path] = bytes
        }
      } catch {
        return .invalid(floor: floor, reason: nil, profile: profile, revision: revision)
      }
      guard payloadCursor.finished else {
        return .invalid(floor: floor, reason: nil, profile: profile, revision: revision)
      }
      for artifact in manifest.artifacts {
        if let owner = PlanManifestParser.profileOwner(artifact.key), owner != profile.rawValue { continue }
        guard let stored = artifacts[artifact.path], stored.count == artifact.byteCount, SHA256.hex(of: stored) == artifact.sha256 else {
          return .invalid(floor: floor, reason: nil, profile: profile, revision: revision)
        }
      }
      do {
        _ = try ProfileDocumentParser.parse(profileBody, profile: profile)
      } catch {
        return .invalid(floor: floor, reason: nil, profile: profile, revision: revision)
      }
      return .valid(Snapshot(
        profile: profile,
        revision: revision,
        floor: floor,
        manifest: manifest,
        manifestBytes: manifestBytes,
        artifacts: artifacts,
        profileBody: profileBody
      ))
    } catch {
      return .invalid(floor: nil, reason: nil, profile: nil, revision: nil)
    }
  }

  private static func append(_ out: inout Data, _ chunk: Data) {
    var prefix = Data()
    put(&prefix, UInt32(chunk.count))
    out.append(prefix)
    out.append(chunk)
  }

  private static func put(_ out: inout Data, _ value: UInt32) {
    out.append(UInt8((value >> 24) & 0xff))
    out.append(UInt8((value >> 16) & 0xff))
    out.append(UInt8((value >> 8) & 0xff))
    out.append(UInt8(value & 0xff))
  }
}

private struct Cursor {
  var data: Data
  var index = 0

  init(_ data: Data) { self.data = data }

  var finished: Bool { index == data.count }

  mutating func take(_ count: Int) throws -> Data {
    guard count >= 0, index + count <= data.count else { throw StoreFailure.corrupt }
    let out = data.subdata(in: index..<(index + count))
    index += count
    return out
  }

  mutating func u32() throws -> Int {
    let raw = try take(4)
    return raw.reduce(0) { ($0 << 8) | Int($1) }
  }

  mutating func block() throws -> Data {
    let count = try u32()
    return try take(count)
  }

  mutating func string() throws -> String {
    let raw = try block()
    if raw.contains(0) { throw StoreFailure.io("nul") }
    guard let text = String(data: raw, encoding: .utf8) else { throw StoreFailure.corrupt }
    return text
  }

}
