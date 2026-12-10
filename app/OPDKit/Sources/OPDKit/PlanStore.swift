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
    try applyFence()
    guard ActivationTokens.shared.owns(state.token, store) else { throw StoreFailure.io("activation") }
    return Activation(token: state.token, accountID: state.accountID, profileID: state.profileID)
  }

  @discardableResult
  public func setActiveSession(account: AccountID, profile: ProfileID, revision: String) throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try load()
    try requireRevision(revision)
    try finishAccountRemoval()
    if try files.exists(AccountLayout.accountDirectory(account)) {
      try files.withLock(AccountLayout.accountDirectory(account)) {
        try noteAdvance(account, profile: profile, selected: revision)
      }
    }
    let next = ActivationTokens.shared.issue(store)
    ActivationTokens.shared.revoke(state.token)
    state = Active(token: next, accountID: account, profileID: profile, revision: revision, removed: false)
    try applyFence()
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
    if let revision = revisions[profile] {
      let changed = revision != state.revision || state.removed
      if changed {
        try files.withLock(AccountLayout.accountDirectory(account)) {
          try writeFence(account, profile: profile, blocked: state.revision, granted: revision, current: nil)
        }
      }
      state.revision = revision
      state.removed = false
      try applyFence()
      if changed {
        rotateToken()
        try clearHold(account)
      }
      return
    }
    try files.withLock(AccountLayout.accountDirectory(account)) {
      try writeFence(account, profile: profile, blocked: state.revision, granted: nil, current: nil)
    }
    state.removed = true
    rotateToken()
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    try load()
    releaseAllStaging()
    live.removeAll()
    liveRevision.removeAll()
    if let account = state.accountID, pendingAccountRemoval == nil, try readSignOut() == nil {
      let source = AccountLayout.accountDirectory(account)
      let job = SignOutJob(
        source: source,
        destination: AccountLayout.trashEntry(UUID().uuidString.lowercased()),
        marker: UUID().uuidString.lowercased(),
        phase: "pending"
      )
      if try files.exists(source) {
        try files.write(Data(job.marker.utf8), to: "\(source)/.signout")
      }
      try writeSignOut(job)
      pendingAccountRemoval = job
    }
    rotateToken()
    state = Active(token: state.token)
    try finishAccountRemoval()
    return Activation(token: state.token, accountID: nil, profileID: nil)
  }

  private func finishAccountRemoval() throws {
    guard try readSignOut() != nil || pendingAccountRemoval != nil else { return }
    try retry("sign-out") {
      guard var job = try readSignOut() else {
        pendingAccountRemoval = nil
        return
      }
      if job.phase == "pending" {
        var renamed = false
        if try files.exists(job.source), try signOutMarkerMatches(job) {
          try files.withLock(job.source) {
            guard try signOutMarkerMatches(job) else { return }
            try files.rename(job.source, to: job.destination)
            renamed = true
          }
          if renamed {
            job.phase = "renamed"
            try writeSignOut(job)
          }
        } else if try files.exists(job.destination) {
          job.phase = "renamed"
          try writeSignOut(job)
        } else {
          if try files.exists(AccountLayout.signOutRecord) { try files.remove(AccountLayout.signOutRecord) }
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
        if try files.exists(AccountLayout.signOutRecord) { try files.remove(AccountLayout.signOutRecord) }
        if try files.exists(AccountLayout.accounts) { try files.syncParent(of: AccountLayout.signOutRecord) }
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
    try applyFence()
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
    guard !state.revision.isEmpty, !state.removed else {
      return .noSession
    }
    if (try? files.exists(AccountLayout.pause(account))) == true { return .paused(state.token) }
    if let until = try? backoffUntil(account), clock.now() < until { return .backedOff(until, state.token) }
    try applyFence()
    guard !state.removed else { return .noSession }
    sweepLooseTemps(account)
    let revision = state.revision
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
    try files.withLock(AccountLayout.accountDirectory(account)) {
      guard admit(account, attempt, activation) else {
        releaseStaging(attempt)
        effect = .staleActivation
        return
      }
      guard try publishRevisionAllowed(account, profile: profile, attempt: revision) else {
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
      try files.write(sealed, to: temp, maximumBytes: PlanLimits.encodedBytes)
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
      try recordInstalledRevision(account, profile: profile, installed: revision)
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
    try applyFence()
    return state.accountID == account && state.profileID != nil
  }

  private func currentPlan(_ account: AccountID) throws -> Snapshot? {
    guard state.accountID == account, let profile = state.profileID, !state.removed, state.revision.isEmpty == false else {
      return nil
    }
    guard case .valid(let snapshot, _) = try accountFile(account) else { return nil }
    guard snapshot.profile == profile, snapshot.revision == state.revision else { return nil }
    if try scopedBaseline(account) { return nil }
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

  private func applyFence() throws {
    guard let account = state.accountID, let profile = state.profileID else { return }
    switch try lookupFence(account, profile: profile) {
    case .absent:
      break
    case .unreadable:
      state.removed = true
    case .record(let fence):
      if fenceBlocks(state.revision, fence) { state.removed = true }
    }
  }

  private func revisionNewer(_ selected: String, than baseline: String) -> Bool {
    if let next = Int(selected), let previous = Int(baseline) { return next > previous }
    return false
  }

  private func fenceBlocks(_ selected: String, _ fence: ProfileFence) -> Bool {
    if let current = fence.current {
      if selected == current { return false }
      if revisionNewer(selected, than: current) { return false }
      return true
    }
    if let granted = fence.granted, granted != fence.revision, selected == granted { return false }
    if revisionNewer(selected, than: fence.revision) { return false }
    return true
  }

  private func noteAdvance(_ account: AccountID, profile: ProfileID, selected: String) throws {
    if case .valid(let snapshot, _) = try accountFile(account), snapshot.profile == profile,
      revisionNewer(selected, than: snapshot.revision) {
      try writeFence(account, profile: profile, blocked: snapshot.revision, granted: selected, current: nil)
      return
    }
    if case .record(let fence) = try lookupFence(account, profile: profile), let current = fence.current,
      revisionNewer(selected, than: current) {
      try writeFence(account, profile: profile, blocked: current, granted: selected, current: nil)
    }
  }

  private func publishRevisionAllowed(_ account: AccountID, profile: ProfileID, attempt: String) throws -> Bool {
    switch try lookupFence(account, profile: profile) {
    case .unreadable:
      return false
    case .record(let fence):
      return !fenceBlocks(attempt, fence)
    case .absent:
      if case .valid(let snapshot, _) = try accountFile(account), snapshot.profile == profile {
        return attempt == snapshot.revision || revisionNewer(attempt, than: snapshot.revision)
      }
      return true
    }
  }

  private func scopedBaseline(_ account: AccountID) throws -> Bool {
    guard let profile = state.profileID, try files.exists(AccountLayout.diagnostic(account)) else { return false }
    guard let object = try? jsonObject(AccountLayout.diagnostic(account)),
      let reason = JSON.string(object["reason"] ?? NSNull()), reason.hasPrefix("missing-field:"),
      let recorded = JSON.string(object["profile"] ?? NSNull()).flatMap(ProfileID.init), recorded == profile,
      JSON.string(object["revision"] ?? NSNull()) == state.revision
    else { return false }
    return true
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

  private func writeFence(
    _ account: AccountID,
    profile: ProfileID,
    blocked: String,
    granted: String?,
    current: String?
  ) throws {
    var profiles = try fenceEntries(account)
    var entry: [String: Any] = ["revision": blocked]
    if let granted { entry["granted"] = granted }
    if let current { entry["current"] = current }
    profiles[profile.rawValue] = entry
    try writeJSON(["profiles": profiles], AccountLayout.fenceFile(account))
  }

  private func recordInstalledRevision(_ account: AccountID, profile: ProfileID, installed: String) throws {
    try writeFence(account, profile: profile, blocked: installed, granted: nil, current: installed)
  }

  private func lookupFence(_ account: AccountID, profile: ProfileID) throws -> FenceLookup {
    let path = AccountLayout.fenceFile(account)
    guard try files.exists(path) else { return .absent }
    guard let object = try? jsonObject(path), let profiles = object["profiles"] as? [String: Any] else { return .unreadable }
    guard let value = profiles[profile.rawValue], let entry = value as? [String: Any] else { return .absent }
    guard let revision = JSON.string(entry["revision"] ?? NSNull()) else { return .unreadable }
    return .record(ProfileFence(
      revision: revision,
      granted: JSON.string(entry["granted"] ?? NSNull()),
      current: JSON.string(entry["current"] ?? NSNull())
    ))
  }

  private func fenceEntries(_ account: AccountID) throws -> [String: [String: Any]] {
    switch try lookupRawFence(account) {
    case .absent, .unreadable:
      return [:]
    case .entries(let map):
      return map
    }
  }

  private func lookupRawFence(_ account: AccountID) throws -> RawFence {
    let path = AccountLayout.fenceFile(account)
    guard try files.exists(path) else { return .absent }
    guard let object = try? jsonObject(path), let profiles = object["profiles"] as? [String: Any] else { return .unreadable }
    var map: [String: [String: Any]] = [:]
    for (key, value) in profiles {
      if let entry = value as? [String: Any] { map[key] = entry }
    }
    return .entries(map)
  }

  private func signOutMarkerMatches(_ job: SignOutJob) throws -> Bool {
    let path = "\(job.source)/.signout"
    guard try files.exists(path) else { return false }
    return String(decoding: try files.read(path, maximumBytes: 80), as: UTF8.self) == job.marker
  }

  private func writeSignOut(_ job: SignOutJob) throws {
    try writeJSON(
      ["source": job.source, "destination": job.destination, "marker": job.marker, "phase": job.phase],
      AccountLayout.signOutRecord
    )
  }

  private func readSignOut() throws -> SignOutJob? {
    guard try files.exists(AccountLayout.signOutRecord) else { return nil }
    guard let object = try? jsonObject(AccountLayout.signOutRecord),
      let source = JSON.string(object["source"] ?? NSNull()),
      let destination = JSON.string(object["destination"] ?? NSNull()),
      let marker = JSON.string(object["marker"] ?? NSNull()),
      let phase = JSON.string(object["phase"] ?? NSNull())
    else { return nil }
    return SignOutJob(source: source, destination: destination, marker: marker, phase: phase)
  }
}

private struct Active {
  var token: UInt64 = 0
  var accountID: AccountID?
  var profileID: ProfileID?
  var revision: String = ""
  var removed = false
}

enum SealRead {
  case valid(Snapshot)
  case invalid(floor: PlanVersion?, reason: String?, profile: ProfileID?, revision: String?)
}

enum FenceLookup {
  case absent
  case record(ProfileFence)
  case unreadable
}

enum RawFence {
  case absent
  case unreadable
  case entries([String: [String: Any]])
}

struct ProfileFence {
  var revision: String
  var granted: String?
  var current: String?
}

struct SignOutJob: Equatable {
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
      let payload = try cursor.block()
      guard cursor.finished else { return .invalid(floor: nil, reason: nil, profile: nil, revision: nil) }
      let floor = PlanVersion(floorText)
      let profile = ProfileID(profileName)
      guard owner == account.rawValue, !revision.isEmpty, !AccountLayout.containsNUL(revision) else {
        return .invalid(floor: nil, reason: nil, profile: nil, revision: nil)
      }
      guard let profile, let floor else { return .invalid(floor: nil, reason: nil, profile: nil, revision: nil) }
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
