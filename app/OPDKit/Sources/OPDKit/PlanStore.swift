import Foundation

/// One sealed plan file per account. Every read verifies that file for the current session.
public actor PlanStore {
  private static let cleanupReserve = 512
  private static let baselineReserve = 512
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
  private var stageIdentity: [UInt64: (device: UInt64, inode: UInt64)] = [:]
  private var priorLock = false
  private var authLockHeld = false

  public init(root: DirectoryFileRoot, clock: any OPDClock) {
    files = root
    self.clock = clock
  }

  public func storageAvailable() -> Bool { files.protectedStorageAvailable() }
  public func now() -> Date { clock.now() }

  func setAfterSeal(_ hook: (@Sendable (String) -> Void)?) { afterSeal = hook }
  func currentAttempt(for account: AccountID) -> AttemptID? { live[account.rawValue] }
  func stagingPath(_ attempt: AttemptID) -> String? { staging[attempt.raw] }
  func holdsStageIdentity(_ attempt: AttemptID) -> Bool { stageIdentity[attempt.raw] != nil }

  public func activation() throws -> Activation {
    try load()
    ensureToken()
    guard ActivationTokens.shared.owns(state.token, store) else { throw StoreFailure.io("activation") }
    guard let account = state.accountID, let profile = state.profileID else {
      return Activation(token: state.token, accountID: nil, profileID: nil)
    }
    let bound = try withAuth(account) {
      switch try authorization(account, profile: profile, revision: state.revision, generation: state.generation) {
      case .allowed, .baseline:
        return true
      case .unavailable, .closed:
        return false
      }
    }
    guard bound else { return Activation(token: state.token, accountID: nil, profileID: nil) }
    return Activation(token: state.token, accountID: account, profileID: profile)
  }

  @discardableResult
  public func setActiveSession(account: AccountID, profile: ProfileID, revision: String) throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try load()
    try requireRevision(revision)
    try finishAccountRemoval()
    let bound = try withAuth(account) { () -> (UInt64, UInt64, UInt64, String) in
      switch try loadAuth(account) {
      case .ready(var auth):
        try settlePlanTransition(account, auth: &auth)
      case .lost, .unreadable:
        throw StoreFailure.io("lost")
      case .unavailable:
        throw StoreFailure.io("read")
      case .absent:
        break
      }
      try resumeSignOutIntent(account)
      try resumeDurableCleanup(account)
      if try signOutBlocked(account) { throw StoreFailure.io("sign-out") }
      let next = try advance(account, profile: profile, revision: revision)
      guard case .ready(let auth) = try loadAuth(account) else { throw StoreFailure.io("lost") }
      try removeBound(AccountLayout.outcome(account, kind: "pause", installation: auth.installation, generation: next, profile: profile.rawValue, revision: revision), account: account, profile: profile, generation: next, revision: revision, installation: auth.installation)
      try removeBound(AccountLayout.outcome(account, kind: "backoff", installation: auth.installation, generation: next, profile: profile.rawValue, revision: revision), account: account, profile: profile, generation: next, revision: revision, installation: auth.installation)
      try claimActivation(account, installation: auth.installation)
      return (next, auth.transition, auth.grantVersion, auth.installation)
    }
    let next = ActivationTokens.shared.issue(store)
    ActivationTokens.shared.revoke(state.token)
    state = Active(
      token: next,
      accountID: account,
      profileID: profile,
      revision: revision,
      removed: false,
      generation: bound.0,
      transition: bound.1,
      grantVersion: bound.2,
      installation: bound.3
    )
    return Activation(token: state.token, accountID: account, profileID: profile)
  }

  @discardableResult
  public func recoverActiveSession(
    account: AccountID,
    profile: ProfileID,
    revision: String,
    verified: [ProfileID: String],
    bindSeal: Bool
  ) throws -> Activation {
    guard files.protectedStorageAvailable() else { throw StoreFailure.storageUnavailable }
    try load()
    try requireRevision(revision)
    guard verified[profile] == revision else { throw StoreFailure.io("activation") }
    for value in verified.values { try requireRevision(value) }
    _ = bindSeal
    let bound = try withAuth(account) { () -> (UInt64, UInt64, UInt64, String) in
      if try files.exists(AccountLayout.cleanupReceipt(account)) { throw StoreFailure.io("sign-out") }
      if try files.exists("\(AccountLayout.accountDirectory(account))/.signout") { throw StoreFailure.io("sign-out") }
      switch try loadAuth(account) {
      case .unreadable, .lost:
        break
      case .unavailable:
        throw StoreFailure.io("read")
      case .absent, .ready:
        throw StoreFailure.io("activation")
      }
      let water: UInt64
      switch try evidenceMark(account) {
      case .value(let stored, _):
        water = stored
      case .none, .empty:
        if try retainedInstallation(account) { throw StoreFailure.io("lost") }
        water = 0
      case .corrupt:
        throw StoreFailure.io("generation")
      }
      let (next, overflow) = water.addingReportingOverflow(1)
      if overflow || next > UInt64(Int.max) { throw StoreFailure.io("generation") }
      let installation = UUID().uuidString.lowercased()
      var profiles: [String: ProfileAuth] = [:]
      for (id, granted) in verified {
        profiles[id.rawValue] = ProfileAuth(revision: granted, removed: false, baseline: nil, baselineRevision: nil)
      }
      var created = AccountAuth(
        generation: next,
        transition: 0,
        installation: installation,
        profiles: profiles,
        cleanup: nil
      )
      if bindSeal,
        case .valid(let snapshot, let bytes) = try accountFile(account),
        snapshot.profile == profile, snapshot.revision == revision {
        created.seal = SHA256.hex(of: bytes)
      } else if try files.exists(AccountLayout.generationFile(account)) {
        let stamp = try files.read(AccountLayout.generationFile(account), maximumBytes: 80)
        try files.write(stamp, to: AccountLayout.predecessorStamp(account))
      }
      try prepareAuth(account, &created)
      if created.seal != nil {
        try files.write(Data("\(installation) \(next)\n".utf8), to: AccountLayout.generationFile(account))
      }
      try writeAuth(account, &created, mandatory: false)
      guard case .ready(let auth) = try loadAuth(account) else { throw StoreFailure.io("lost") }
      try claimActivation(account, installation: auth.installation)
      return (auth.generation, auth.transition, auth.grantVersion, auth.installation)
    }
    let issued = ActivationTokens.shared.issue(store)
    ActivationTokens.shared.revoke(state.token)
    state = Active(
      token: issued,
      accountID: account,
      profileID: profile,
      revision: revision,
      removed: false,
      generation: bound.0,
      transition: bound.1,
      grantVersion: bound.2,
      installation: bound.3
    )
    return Activation(token: issued, accountID: account, profileID: profile)
  }

  public func setOwnProfiles(_ revisions: [ProfileID: String], activation: UInt64) throws {
    try load()
    guard owns(activation), let profile = state.profileID, let account = state.accountID else {
      throw StoreFailure.io("activation")
    }
    for value in revisions.values { try requireRevision(value) }
    let reconciled = try withAuth(account) { () -> AccountAuth in
      if try signOutBlocked(account) { throw StoreFailure.io("sign-out") }
      switch try loadAuth(account) {
      case .ready(let auth):
        guard auth.generation == state.generation,
          auth.installation == state.installation,
          auth.grantVersion == state.grantVersion
        else { throw StoreFailure.io("activation") }
        guard let current = auth.profiles[profile.rawValue], !current.removed, current.revision == state.revision else {
          throw StoreFailure.io("activation")
        }
      case .unavailable:
        throw StoreFailure.io("read")
      case .absent, .lost, .unreadable:
        throw StoreFailure.io("activation")
      }
      let updated = try reconcile(account, grants: revisions)
      let transition = try currentTransition(account)
      guard updated.generation == state.generation, updated.transition == transition else {
        throw StoreFailure.io("activation")
      }
      if let entry = updated.profiles[profile.rawValue], !entry.removed,
        entry.revision != state.revision || entry.removed != state.removed {
        try clearHold(account, profile: profile, generation: updated.generation, revision: state.revision)
        try clearHold(account, profile: profile, generation: updated.generation, revision: entry.revision)
      }
      return updated
    }
    guard let entry = reconciled.profiles[profile.rawValue] else {
      state.removed = true
      rotateToken()
      return
    }
    let grantChanged = reconciled.grantVersion != state.grantVersion
    let changed = entry.revision != state.revision || entry.removed != state.removed
    state.revision = entry.revision
    state.removed = entry.removed
    state.generation = reconciled.generation
    state.transition = reconciled.transition
    state.grantVersion = reconciled.grantVersion
    if changed || grantChanged { rotateToken() }
  }

  @discardableResult
  public func clearActiveSession() throws -> Activation {
    try load()
    releaseAllStaging()
    live.removeAll()
    liveRevision.removeAll()
    if let account = state.accountID, pendingAccountRemoval == nil, !state.installation.isEmpty {
      let decision = try withAuth(account) { () -> String in
        switch try loadAuth(account) {
        case .ready(let auth):
          return auth.installation == state.installation ? "match" : "other"
        case .absent:
          return "absent"
        case .lost, .unreadable, .unavailable:
          return "blocked"
        }
      }
      if decision == "match" || decision == "blocked" {
        if let existing = try readSignOutIntent(account),
          existing.installation == state.installation,
          existing.closedGeneration == state.generation {
          pendingAccountRemoval = existing
        } else {
          pendingAccountRemoval = SignOutJob(
            account: account.rawValue,
            trash: derivedTrash(account, state.generation),
            marker: UUID().uuidString.lowercased(),
            phase: "pending",
            closedGeneration: state.generation,
            installation: state.installation
          )
        }
      }
    }
    if let account = state.accountID {
      try withAuth(account) {
        if try activationCurrent(account) {
          let text = String(decoding: try files.read(AccountLayout.sessionOwner(), maximumBytes: 200), as: UTF8.self)
          let signedOut = text.replacingOccurrences(of: " active", with: " signed-out")
          try files.write(Data(signedOut.utf8), to: AccountLayout.sessionOwner())
        } else if try activationSuperseded(account) {
          throw StoreFailure.io("activation")
        }
      }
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
        switch try loadAuth(account) {
        case .unavailable, .unreadable, .lost:
          throw StoreFailure.io("sign-out")
        case .absent:
          if pending.closedGeneration > 0 { throw StoreFailure.io("sign-out") }
          pendingAccountRemoval = nil
          return
        case .ready(var auth):
          if let existing = auth.cleanup, existing.installation == auth.installation,
            existing.trash != pending.trash || existing.closedGeneration != pending.closedGeneration {
            try runCleanup(account, auth: &auth, job: existing)
            guard case .ready(let latest) = try loadAuth(account) else { throw StoreFailure.io("sign-out") }
            auth = latest
          }
          if auth.cleanup == nil {
            guard auth.installation == pending.installation, auth.generation == pending.closedGeneration else {
              pendingAccountRemoval = nil
              return
            }
            let (bumped, overflow) = auth.generation.addingReportingOverflow(1)
            if overflow || bumped > UInt64(Int.max) { throw StoreFailure.io("generation") }
            auth.generation = bumped
            var job = pending
            job.phase = "pending"
            auth.cleanup = job
            try preflightSignOut(account, auth, job)
            try prepareAuth(account, &auth)
            try writeSignOutReceipt(account, job)
            try writeAuth(account, &auth, mandatory: true)
          }
          guard let job = auth.cleanup else { return }
          guard job.trash == pending.trash, job.closedGeneration == pending.closedGeneration, job.account == pending.account else {
            throw StoreFailure.corrupt
          }
          try runCleanup(account, auth: &auth, job: job)
        }
      }
    }
    pendingAccountRemoval = nil
  }

  public func versionFloor(for account: AccountID, activation: UInt64) throws -> PlanVersion? {
    guard try readable(activation, account: account) else { return nil }
    return try withAuth(account) {
      guard case .ready(let auth) = try loadAuth(account),
        try boundToSession(account, auth: auth),
        let profile = state.profileID,
        let entry = auth.profiles[profile.rawValue],
        !entry.removed,
        entry.revision == state.revision
      else { return nil }
      switch try accountFile(account) {
      case .valid(let snapshot, let bytes):
        guard snapshot.profile == profile, snapshot.revision == state.revision else { return nil }
        let hash = SHA256.hex(of: bytes)
        guard let seal = auth.seal, seal == hash else { return nil }
        return snapshot.floor
      case .invalid(let known, _, let sealedProfile, let sealedRevision):
        guard sealedProfile == profile, sealedRevision == state.revision, let seal = auth.seal else { return nil }
        let planted = try files.read(AccountLayout.planFile(account), maximumBytes: PlanLimits.encodedBytes)
        guard SHA256.hex(of: planted) == seal else { return nil }
        return known
      case .absent, .ioError:
        return nil
      }
    }
  }

  public func readPlan(for account: AccountID, activation: UInt64) throws -> PlanPair? {
    guard try readable(activation, account: account) else { return nil }
    guard try settlePublishedPlan(account) else { return nil }
    guard try release(account, allowingBaseline: false) else { return nil }
    guard let staged = try stagedSeal(account) else { return nil }
    let pair = describedPair(staged.snapshot)
    guard try releaseSeal(account, bytes: staged.bytes, allowingBaseline: false) else { return nil }
    return pair
  }

  public func retainedVersions(for account: AccountID, activation: UInt64) throws -> [PlanVersion] {
    guard let plan = try readPlan(for: account, activation: activation)?.plan else { return [] }
    return [plan.version]
  }

  public func profile(account: AccountID, profile: ProfileID, activation: UInt64) throws -> ProfileAvailability {
    guard try readable(activation, account: account), state.profileID == profile else { return .notInstalled }
    guard try release(account, allowingBaseline: false) else { return .notInstalled }
    guard let staged = try stagedSeal(account), staged.snapshot.profile == profile else { return .notInstalled }
    let document = try ProfileDocumentParser.parse(staged.snapshot.profileBody, profile: profile)
    guard try releaseSeal(account, bytes: staged.bytes, allowingBaseline: false) else { return .notInstalled }
    return .document(document)
  }

  public func servingSnapshot(activation: UInt64) throws -> ServingSnapshot? {
    if !owns(activation) { throw StoreFailure.io("activation") }
    guard let account = state.accountID, let profileID = state.profileID else { return nil }
    guard try release(account, allowingBaseline: false) else { return nil }
    guard let staged = try stagedSeal(account) else { return nil }
    let pair = describedPair(staged.snapshot)
    let document = try ProfileDocumentParser.parse(staged.snapshot.profileBody, profile: profileID)
    let snapshot = ServingSnapshot(
      activation: state.token,
      accountID: account,
      profileID: profileID,
      plan: pair.plan,
      profile: .document(document)
    )
    guard try releaseSeal(account, bytes: staged.bytes, allowingBaseline: false) else { return nil }
    return snapshot
  }

  public func diagnostic(for account: AccountID, activation: UInt64) throws -> PlanDiagnostic? {
    guard try readable(activation, account: account), let profile = state.profileID else { return nil }
    if let baseline = try durableBaseline(account) {
      let built = PlanDiagnostic(
        accountID: account,
        profileID: profile,
        revision: state.revision,
        reason: baseline,
        updateNeeded: true,
        recordedAt: clock.now()
      )
      guard try release(account, allowingBaseline: true) else { return nil }
      return built
    }
    let built: PlanDiagnostic?
    if case .invalid(_, let reason, let sealedProfile, let sealedRevision) = try accountFile(account),
      let reason, sealedProfile == profile, sealedRevision == state.revision {
      built = PlanDiagnostic(
        accountID: account,
        profileID: profile,
        revision: state.revision,
        reason: redactedReason(reason),
        updateNeeded: true,
        recordedAt: clock.now()
      )
    } else if let object = try? strictObject(holdPath(account, "diagnostic", profile: profile, generation: state.generation, revision: state.revision)),
      !redactedReason(JSON.string(object["reason"] ?? NSNull()) ?? "").isEmpty,
      let reason = Optional(redactedReason(JSON.string(object["reason"] ?? NSNull()) ?? "")), !reason.isEmpty,
      let updateNeeded = JSON.boolean(object["updateNeeded"] ?? NSNull()),
      let recorded = JSON.integer(object["recordedAt"] ?? NSNull()),
      let recordedProfile = JSON.string(object["profile"] ?? NSNull()).flatMap(ProfileID.init),
      recordedProfile == profile,
      JSON.string(object["account"] ?? NSNull()) == account.rawValue,
      JSON.string(object["installation"] ?? NSNull()) == state.installation,
      JSON.string(object["revision"] ?? NSNull()) == state.revision,
      let recordedGeneration = JSON.integer(object["generation"] ?? NSNull()),
      UInt64(recordedGeneration) == state.generation {
      built = PlanDiagnostic(
        accountID: account,
        profileID: profile,
        revision: state.revision,
        reason: reason,
        updateNeeded: updateNeeded,
        recordedAt: Date(timeIntervalSince1970: TimeInterval(recorded) / 1000)
      )
    } else {
      built = nil
    }
    guard let built else { return nil }
    guard try withAuth(account, {
      guard case .ready(let auth) = try loadAuth(account), try boundToSession(account, auth: auth) else { return false }
      guard let entry = auth.profiles[profile.rawValue], !entry.removed, entry.revision == state.revision else { return false }
      guard auth.grantVersion == state.grantVersion else { return false }
      if let baseline = entry.baseline {
        return redactedReason(baseline) == built.reason
      }
      return true
    }) else { return nil }
    return built
  }

  func admitSync() throws -> Admission {
    guard files.protectedStorageAvailable() else { return .deferred }
    try load()
    guard let account = state.accountID, let profile = state.profileID else { return .noSession }
    guard !state.revision.isEmpty else { return .noSession }
    switch try withAuth(account, {
      let decision = try admitGate(account, profile: profile)
      if case .ready = decision { sweepLooseTemps(account) }
      return decision
    }) {
    case .deferred:
      return .deferred
    case .closed:
      return .noSession
    case .paused:
      return .paused(state.token)
    case .backoff(let until):
      return .backedOff(until, state.token)
    case .ready:
      break
    }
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
    if state.revision != revision {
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
    var pendingSeal: Data?
    var pendingTemp: String?
    var pendingHeld: HeldWrite?
    do {
    try withAuth(account) {
      guard admit(account, attempt, activation) else {
        releaseStaging(attempt)
        effect = .staleActivation
        return
      }
      let admitted = liveGeneration[account.rawValue] ?? 0
      var carried: AccountAuth?
      switch try loadAuth(account) {
      case .unavailable:
        throw StoreFailure.io("read")
      case .ready(let auth):
        carried = auth
        guard auth.generation == admitted else {
          releaseStaging(attempt)
          effect = .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
          return
        }
      default:
        releaseStaging(attempt)
        effect = .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
        return
      }
      guard try canAdmit(account, profile: profile, revision: revision, generation: admitted) else {
        releaseStaging(attempt)
        effect = .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
        return
      }
      guard admit(account, attempt, activation), state.revision == revision else {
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
        guard var auth = carried else { throw StoreFailure.io("read") }
        auth.seal = SHA256.hex(of: sealed)
        try retireBaseline(account, auth: &auth, profile: profile, revision: revision, generation: admitted)
        try bindInstallation(account, auth.installation, generation: auth.generation, seal: auth.seal, force: true)
        if try files.exists(AccountLayout.planTransition(account)) {
          try files.unlinkRegularFile(AccountLayout.planTransition(account))
        }
        releaseStaging(attempt)
        state.transition = auth.transition
        finishAttempt(account, attempt)
        try? removeBound(holdPath(account, "diagnostic", profile: profile, generation: admitted, revision: revision), account: account, profile: profile, generation: admitted, revision: revision, installation: state.installation)
        try? removeBound(holdPath(account, "backoff", profile: profile, generation: admitted, revision: revision), account: account, profile: profile, generation: admitted, revision: revision, installation: state.installation)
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
      let held = try files.openStage(temp)
      stageIdentity[attempt.raw] = (held.device, held.inode)
      pendingSeal = sealed
      pendingTemp = temp
      pendingHeld = held
    }
    if let sealed = pendingSeal, let temp = pendingTemp, let held = pendingHeld {
      defer { held.releaseDescriptor() }
      try files.notice(temp)
      try files.writeHeld(held, relative: temp, data: sealed, maximumBytes: PlanLimits.encodedBytes)
      afterSeal?(temp)
      guard files.heldMatches(held, temp), try files.read(temp, maximumBytes: PlanLimits.encodedBytes) == sealed else {
        releaseOwnedStage(attempt, held: held, path: temp)
        return .rejected(PlanRejection(reason: "hash-mismatch:plan", updateNeeded: true, backsOff: true))
      }
      try withAuth(account) {
        let admitted = liveGeneration[account.rawValue] ?? 0
        guard files.heldMatches(held, temp) else {
          releaseOwnedStage(attempt, held: held, path: temp)
          effect = .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
          return
        }
        guard admit(account, attempt, activation), state.revision == revision else {
          releaseOwnedStage(attempt, held: held, path: temp)
          effect = state.revision == revision ? .staleActivation : .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
          return
        }
        guard case .ready(var auth) = try loadAuth(account), auth.generation == admitted else {
          releaseOwnedStage(attempt, held: held, path: temp)
          effect = .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
          return
        }
        guard try canAdmit(account, profile: profile, revision: revision, generation: admitted) else {
          releaseOwnedStage(attempt, held: held, path: temp)
          effect = .rejected(PlanRejection(reason: "stale-revision", updateNeeded: true, backsOff: false))
          return
        }
        guard try stagedSealAdmissible(account, staged: sealed) else {
          releaseOwnedStage(attempt, held: held, path: temp)
          effect = .rejected(PlanRejection(reason: "older-version", updateNeeded: false, backsOff: false))
          return
        }
        if case .valid(_, let bytes) = try accountFile(account), bytes == sealed {
          try files.syncParent(of: AccountLayout.planFile(account))
          auth.seal = SHA256.hex(of: sealed)
          try retireBaseline(account, auth: &auth, profile: profile, revision: revision, generation: admitted)
          try bindInstallation(account, auth.installation, generation: auth.generation, seal: auth.seal, force: true)
          if try files.exists(AccountLayout.planTransition(account)) {
            try files.unlinkRegularFile(AccountLayout.planTransition(account))
          }
          state.transition = auth.transition
          finishAttempt(account, attempt)
          try? removeBound(holdPath(account, "diagnostic", profile: profile, generation: admitted, revision: revision), account: account, profile: profile, generation: admitted, revision: revision, installation: state.installation)
          try? removeBound(holdPath(account, "backoff", profile: profile, generation: admitted, revision: revision), account: account, profile: profile, generation: admitted, revision: revision, installation: state.installation)
          releaseOwnedStage(attempt, held: held, path: temp)
          effect = .unchanged(manifest.version)
          return
        }
        let successor = SHA256.hex(of: sealed)
        var anticipated = auth
        anticipated.seal = successor
        try prepareAuth(account, &anticipated)
        let predecessor = (try? files.read(AccountLayout.planFile(account), maximumBytes: PlanLimits.encodedBytes)).map { SHA256.hex(of: $0) } ?? "absent"
        try files.write(
          Data("\(predecessor) \(successor) \(auth.installation) \(auth.generation)\n".utf8),
          to: AccountLayout.planTransition(account)
        )
        auth.seal = successor
        try files.renameOver(temp, onto: AccountLayout.planFile(account))
        try retireBaseline(account, auth: &auth, profile: profile, revision: revision, generation: admitted)
        try bindInstallation(account, auth.installation, generation: auth.generation, seal: auth.seal, force: true)
        if try files.exists(AccountLayout.planTransition(account)) {
          try files.unlinkRegularFile(AccountLayout.planTransition(account))
        }
        releaseStaging(attempt)
        state.transition = auth.transition
        finishAttempt(account, attempt)
        try? removeBound(holdPath(account, "diagnostic", profile: profile, generation: admitted, revision: revision), account: account, profile: profile, generation: admitted, revision: revision, installation: state.installation)
        try? removeBound(holdPath(account, "backoff", profile: profile, generation: admitted, revision: revision), account: account, profile: profile, generation: admitted, revision: revision, installation: state.installation)
        try? removeBound(holdPath(account, "pause", profile: profile, generation: admitted, revision: revision), account: account, profile: profile, generation: admitted, revision: revision, installation: state.installation)
        effect = .installed(manifest.version)
      }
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
    guard admit(account, attempt, activation), liveRevision[account.rawValue] == state.revision else {
      releaseStaging(attempt)
      return .superseded
    }
    releaseStaging(attempt)
    let generation = liveGeneration[account.rawValue] ?? 0
    let revision = state.revision
    guard let profile = state.profileID else {
      return .superseded
    }
    let outcome = try withAuth(account) { () -> AttemptWrite in
      if try signOutBlocked(account) { return .superseded }
      guard try outcomeAllowed(account, generation: generation, revision: revision) else { return .superseded }
      if rejection.reason.hasPrefix("missing-field:") {
        try recordBaseline(account, profile: state.profileID, revision: revision, generation: generation, reason: rejection.reason)
      }
      try writeDiagnostic(rejection, account, generation: generation)
      if rejection.backsOff { try writeBackoff(account, generation: generation) }
      guard try outcomeAllowed(account, generation: generation, revision: revision) else {
        try removeBound(holdPath(account, "diagnostic", profile: profile, generation: generation, revision: revision), account: account, profile: profile, generation: generation, revision: revision, installation: state.installation)
        try removeBound(holdPath(account, "backoff", profile: profile, generation: generation, revision: revision), account: account, profile: profile, generation: generation, revision: revision, installation: state.installation)
        return .superseded
      }
      return .applied
    }
    if outcome == .applied { finishAttempt(account, attempt) }
    return outcome
  }

  func pauseAttempt(_ attempt: AttemptID, _ activation: UInt64, _ account: AccountID) throws -> AttemptWrite {
    guard admit(account, attempt, activation), liveRevision[account.rawValue] == state.revision else {
      releaseStaging(attempt)
      return .superseded
    }
    releaseStaging(attempt)
    let generation = liveGeneration[account.rawValue] ?? 0
    let revision = state.revision
    guard let profile = state.profileID else {
      return .superseded
    }
    let outcome = try withAuth(account) { () -> AttemptWrite in
      if try signOutBlocked(account) { return .superseded }
      guard try outcomeAllowed(account, generation: generation, revision: revision) else { return .superseded }
      try writePause(account, generation: generation, revision: revision)
      try writeDiagnostic(PlanRejection(reason: "unauthorized", updateNeeded: false, backsOff: false), account, generation: generation)
      guard try outcomeAllowed(account, generation: generation, revision: revision) else {
        try removeBound(holdPath(account, "pause", profile: profile, generation: generation, revision: revision), account: account, profile: profile, generation: generation, revision: revision, installation: state.installation)
        try removeBound(holdPath(account, "diagnostic", profile: profile, generation: generation, revision: revision), account: account, profile: profile, generation: generation, revision: revision, installation: state.installation)
        return .superseded
      }
      return .applied
    }
    if outcome == .applied { finishAttempt(account, attempt) }
    return outcome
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

  private struct StagedSeal {
    var snapshot: Snapshot
    var bytes: Data
  }

  private func stagedSeal(_ account: AccountID) throws -> StagedSeal? {
    guard state.accountID == account, let profile = state.profileID, state.revision.isEmpty == false else {
      return nil
    }
    guard case .valid(let snapshot, let bytes) = try accountFile(account) else { return nil }
    guard snapshot.profile == profile, snapshot.revision == state.revision else { return nil }
    return StagedSeal(snapshot: snapshot, bytes: bytes)
  }

  private func releaseSeal(_ account: AccountID, bytes: Data, allowingBaseline: Bool) throws -> Bool {
    guard let profile = state.profileID else { return false }
    return try withAuth(account) {
      switch try authorization(account, profile: profile, revision: state.revision, generation: state.generation) {
      case .allowed:
        break
      case .baseline:
        if !allowingBaseline { return false }
      case .unavailable, .closed:
        return false
      }
      guard case .ready(let auth) = try loadAuth(account) else { return false }
      guard try boundToSession(account, auth: auth) else { return false }
      guard case .valid(_, let current) = try accountFile(account) else { return false }
      guard current == bytes else { return false }
      let hash = SHA256.hex(of: bytes)
      guard let seal = auth.seal, seal == hash else { return false }
      return true
    }
  }

  private func floorVisible(_ account: AccountID) throws -> Bool {
    guard let profile = state.profileID else { return false }
    return try withAuth(account) {
      guard case .ready(let auth) = try loadAuth(account),
        auth.generation == state.generation,
        let entry = auth.profiles[profile.rawValue],
        !entry.removed,
        entry.revision == state.revision
      else { return false }
      return true
    }
  }

  private func durableBaseline(_ account: AccountID) throws -> String? {
    guard let profile = state.profileID else { return nil }
    return try withAuth(account) {
      guard case .ready(let auth) = try loadAuth(account), try boundToSession(account, auth: auth) else { return nil }
      guard let entry = auth.profiles[profile.rawValue], !entry.removed, entry.revision == state.revision else { return nil }
      return entry.baseline.map(redactedReason)
    }
  }

  private func stagedSealAdmissible(_ account: AccountID, staged: Data) throws -> Bool {
    let inspected = PlanCodec.inspect(staged, account: account)
    let stagedFloor: PlanVersion
    switch inspected {
    case .valid(let snapshot):
      stagedFloor = snapshot.floor
    case .invalid(let floor, _, _, _):
      guard let floor else { return false }
      stagedFloor = floor
    }
    switch try accountFile(account) {
    case .absent:
      return true
    case .valid(let current, let bytes):
      if bytes == staged { return true }
      return stagedFloor >= current.floor
    case .invalid(let known, _, _, _):
      guard let known else { return false }
      return stagedFloor > known
    case .ioError:
      return false
    }
  }

  private func derivedTrash(_ account: AccountID, _ closed: UInt64) -> String {
    "\(AccountLayout.encode(account.rawValue))-\(closed)"
  }

  private func release(_ account: AccountID, allowingBaseline: Bool) throws -> Bool {
    guard let profile = state.profileID else { return false }
    return try withAuth(account) {
      switch try authorization(account, profile: profile, revision: state.revision, generation: state.generation) {
      case .allowed:
        return true
      case .baseline:
        return allowingBaseline
      case .unavailable, .closed:
        return false
      }
    }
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

  private func removeBound(_ path: String, account: AccountID, profile: ProfileID, generation: UInt64, revision: String, installation: String) throws {
    guard let object = try? strictObject(path) else { return }
    let bound = outcomeBinding(object, account: account, profile: profile, generation: generation, revision: revision, installation: installation)
    guard bound,
      JSON.string(object["profile"] ?? NSNull()) == profile.rawValue,
      (Int(JSON.string(object["revision"] ?? NSNull()) ?? "") ?? Int.max) <= (Int(revision) ?? -1),
      JSON.integer(object["generation"] ?? NSNull()) == Int(generation),
      try files.exists(path)
    else { return }
    try files.remove(path)
  }

  private func clearHold(_ account: AccountID, profile: ProfileID, generation: UInt64, revision: String) throws {
    try removeBound(holdPath(account, "pause", profile: profile, generation: generation, revision: revision), account: account, profile: profile, generation: generation, revision: revision, installation: state.installation)
    try removeBound(holdPath(account, "backoff", profile: profile, generation: generation, revision: revision), account: account, profile: profile, generation: generation, revision: revision, installation: state.installation)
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
    if canonicalRevision(revision) == nil { throw StoreFailure.io("revision") }
  }

  private func canonicalRevision(_ revision: String) -> String? {
    canonicalRevisionString(revision)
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

  private func holdPath(_ account: AccountID, _ kind: String, profile: ProfileID, generation: UInt64, revision: String) -> String {
    AccountLayout.outcome(account, kind: kind, installation: state.installation, generation: generation, profile: profile.rawValue, revision: revision)
  }

  private func backoffUntil(_ account: AccountID) throws -> Date? {
    guard let profile = state.profileID else { return nil }
    let path = holdPath(account, "backoff", profile: profile, generation: state.generation, revision: state.revision)
    guard try files.exists(path) else { return nil }
    guard let object = try? strictObject(path),
      JSON.string(object["account"] ?? NSNull()) == account.rawValue,
      let millis = JSON.integer(object["nextAttemptAt"] ?? NSNull())
    else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(millis) / 1000)
  }

  private func writeDiagnostic(_ rejection: PlanRejection, _ account: AccountID, generation: UInt64) throws {
    let millis = Int(clock.now().timeIntervalSince1970 * 1000)
    let reason = redactedReason(rejection.reason)
    var object: [String: Any] = [
      "account": account.rawValue,
      "reason": reason,
      "updateNeeded": rejection.updateNeeded,
      "recordedAt": millis,
      "generation": Int(generation),
      "installation": state.installation,
    ]
    if let profile = state.profileID {
      object["profile"] = profile.rawValue
      object["revision"] = state.revision
    }
    guard let profile = state.profileID else { return }
    try writeJSON(object, holdPath(account, "diagnostic", profile: profile, generation: generation, revision: state.revision))
  }

  private func writeBackoff(_ account: AccountID, generation: UInt64) throws {
    let existing = state.profileID.map { holdPath(account, "backoff", profile: $0, generation: generation, revision: state.revision) }.flatMap { try? strictObject($0) }
    let scoped = existing.flatMap { object -> Int? in
      guard JSON.string(object["account"] ?? NSNull()) == account.rawValue,
        JSON.string(object["installation"] ?? NSNull()) == state.installation,
        JSON.string(object["profile"] ?? NSNull()) == state.profileID?.rawValue,
        JSON.string(object["revision"] ?? NSNull()) == state.revision,
        JSON.integer(object["generation"] ?? NSNull()) == Int(generation)
      else { return nil }
      return JSON.integer(object["failureCount"] ?? NSNull())
    }
    let count = (scoped ?? 0) + 1
    let delay = min(900, 30 * (1 << min(count - 1, 5)))
    let until = clock.now().addingTimeInterval(TimeInterval(delay))
    var object: [String: Any] = [
      "account": account.rawValue,
      "failureCount": count,
      "nextAttemptAt": Int(until.timeIntervalSince1970 * 1000),
      "generation": Int(generation),
      "revision": state.revision,
      "installation": state.installation,
    ]
    if let profile = state.profileID { object["profile"] = profile.rawValue }
    guard let profile = state.profileID else { return }
    try writeJSON(object, holdPath(account, "backoff", profile: profile, generation: generation, revision: state.revision))
  }

  private func writePause(_ account: AccountID, generation: UInt64, revision: String) throws {
    var object: [String: Any] = [
      "account": account.rawValue,
      "reason": "unauthorized",
      "generation": Int(generation),
      "revision": revision,
      "installation": state.installation,
    ]
    if let profile = state.profileID { object["profile"] = profile.rawValue }
    guard let profile = state.profileID else { return }
    try writeJSON(object, holdPath(account, "pause", profile: profile, generation: generation, revision: revision))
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
    guard let path = staging[attempt.raw] else {
      stageIdentity[attempt.raw] = nil
      return
    }
    let identity = stageIdentity[attempt.raw]
    staging[attempt.raw] = nil
    stageIdentity[attempt.raw] = nil
    LiveTemps.shared.release(path, store)
    guard let identity else { return }
    let unlink = { try? self.files.unlinkIfMatches(path, device: identity.device, inode: identity.inode) }
    if authLockHeld {
      unlink()
    } else if let account = state.accountID {
      try? withAuth(account) { unlink() }
    }
  }

  private func releaseAllStaging() {
    for attempt in Array(staging.keys) { releaseStaging(AttemptID(raw: attempt, id: "")) }
  }

  private func withAuth<T>(_ account: AccountID, _ body: () throws -> T) throws -> T {
    if authLockHeld { return try body() }
    priorLock = (try? files.exists(AccountLayout.authorizationLock(account))) ?? false
    authLockHeld = true
    defer { authLockHeld = false }
    var result: Result<T, Error>?
    try files.withLock("authorization") {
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
    case .absent, .lost, .unreadable:
      return .closed
    case .ready(let auth):
      guard try boundToSession(account, auth: auth),
        auth.generation == generation,
        let entry = auth.profiles[profile.rawValue],
        !entry.removed,
        entry.revision == revision
      else {
        return .closed
      }
      if entry.baseline != nil, entry.baselineRevision == revision { return .baseline }
      return .allowed
    }
  }

  private enum AdmitGate {
    case deferred
    case closed
    case paused
    case backoff(Date)
    case ready
  }

  private func admitGate(_ account: AccountID, profile: ProfileID) throws -> AdmitGate {
    switch try loadAuth(account) {
    case .unavailable:
      return .deferred
    case .absent, .lost, .unreadable:
      return .closed
    case .ready:
      break
    }
    guard try canAdmit(account, profile: profile, revision: state.revision, generation: state.generation) else {
      return .closed
    }
    if try scopedHold(holdPath(account, "pause", profile: profile, generation: state.generation, revision: state.revision), account: account, profile: profile) { return .paused }
    if try scopedHold(holdPath(account, "backoff", profile: profile, generation: state.generation, revision: state.revision), account: account, profile: profile),
      let until = try? backoffUntil(account), clock.now() < until {
      return .backoff(until)
    }
    return .ready
  }

  private func scopedHold(_ path: String, account: AccountID, profile: ProfileID) throws -> Bool {
    guard try files.exists(path), let object = try? strictObject(path) else { return false }
    return outcomeBinding(object, account: account, profile: profile, generation: state.generation, revision: state.revision, installation: state.installation)
  }

  private func outcomeBinding(
    _ object: [String: Any],
    account: AccountID,
    profile: ProfileID,
    generation: UInt64,
    revision: String,
    installation: String
  ) -> Bool {
    let recordedInstallation = JSON.string(object["installation"] ?? NSNull())
    guard JSON.string(object["account"] ?? NSNull()) == account.rawValue,
      recordedInstallation == installation,
      identityToken(recordedInstallation ?? ""),
      JSON.string(object["profile"] ?? NSNull()) == profile.rawValue,
      JSON.string(object["revision"] ?? NSNull()) == revision,
      let recorded = JSON.integer(object["generation"] ?? NSNull()),
      UInt64(recorded) == generation
    else { return false }
    return true
  }

  private func generationMatches(_ account: AccountID) throws -> Bool {
    switch try loadAuth(account) {
    case .ready(let auth):
      return auth.generation == state.generation
    case .unavailable, .absent, .lost, .unreadable:
      return false
    }
  }

  private func outcomeAllowed(_ account: AccountID, generation: UInt64, revision: String) throws -> Bool {
    guard let profile = state.profileID else { return false }
    switch try loadAuth(account) {
    case .ready(let auth):
      guard auth.installation == state.installation, auth.generation == generation, let entry = auth.profiles[profile.rawValue] else { return false }
      return !entry.removed && entry.revision == revision
    case .unavailable:
      throw StoreFailure.io("read")
    case .absent, .lost, .unreadable:
      return false
    }
  }

  private func advance(_ account: AccountID, profile: ProfileID, revision: String) throws -> UInt64 {
    switch try loadAuth(account) {
    case .unavailable:
      throw StoreFailure.io("read")
    case .lost:
      throw StoreFailure.io("lost")
    case .unreadable:
      throw StoreFailure.io("lost")
    case .absent:
      switch try evidenceMark(account) {
      case .none, .empty:
        break
      case .value, .corrupt:
        throw StoreFailure.io("lost")
      }
      let installation = UUID().uuidString.lowercased()
      var created = AccountAuth(
        generation: 1,
        transition: 0,
        installation: installation,
        profiles: [profile.rawValue: ProfileAuth(revision: revision, removed: false, baseline: nil, baselineRevision: nil)],
        cleanup: nil
      )
      try writeAuth(account, &created, mandatory: true)
      try bindInstallation(account, created.installation, generation: created.generation, seal: created.seal)
      return created.generation
    case .ready(var auth):
      guard auth.cleanup == nil else { throw StoreFailure.io("sign-out") }
      guard try !signOutBlocked(account) else { throw StoreFailure.io("sign-out") }
      let existing = auth.profiles[profile.rawValue]
      let mutates = existing == nil || existing?.revision != revision || existing?.removed == true
      if mutates {
        let (nextGrant, grantOverflow) = auth.grantVersion.addingReportingOverflow(1)
        if grantOverflow || nextGrant > UInt64(Int.max) { throw StoreFailure.io("generation") }
        auth.grantVersion = nextGrant
      }
      var entry = existing ?? ProfileAuth(revision: revision, removed: false, baseline: nil, baselineRevision: nil)
      if revisionNewer(revision, than: entry.revision) || existing == nil {
        entry.revision = revision
        entry.removed = false
        entry.baseline = nil
        entry.baselineRevision = nil
      }
      auth.profiles[profile.rawValue] = entry
      try writeAuth(account, &auth, mandatory: !mutates)
      try bindInstallation(account, auth.installation, generation: auth.generation, seal: auth.seal)
      return auth.generation
    }
  }

  private func reconcile(_ account: AccountID, grants: [ProfileID: String]) throws -> AccountAuth {
    let granted = Dictionary(uniqueKeysWithValues: grants.map { ($0.key.rawValue, $0.value) })
    switch try loadAuth(account) {
    case .unavailable:
      throw StoreFailure.io("read")
    case .lost, .unreadable, .absent:
      throw StoreFailure.io("activation")
    case .ready(var auth):
      guard auth.cleanup == nil else { throw StoreFailure.io("sign-out") }
      let (nextGrant, grantOverflow) = auth.grantVersion.addingReportingOverflow(1)
      if grantOverflow || nextGrant > UInt64(Int.max) { throw StoreFailure.io("generation") }
      auth.grantVersion = nextGrant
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
      try writeAuth(account, &auth, mandatory: false)
      return auth
    }
  }

  private func resumeDurableCleanup(_ account: AccountID) throws {
    switch try loadAuth(account) {
    case .ready(var auth):
      if let job = auth.cleanup { try runCleanup(account, auth: &auth, job: job) }
    case .absent, .unreadable:
      return
    case .lost:
      throw StoreFailure.io("lost")
    case .unavailable:
      throw StoreFailure.io("read")
    }
  }

  private func runCleanup(_ account: AccountID, auth: inout AccountAuth, job: SignOutJob) throws {
    guard job.account == account.rawValue, isIdentity(job.marker) else { throw StoreFailure.corrupt }
    guard job.trash == derivedTrash(account, job.closedGeneration) else { throw StoreFailure.corrupt }
    let (closedNext, overflow) = job.closedGeneration.addingReportingOverflow(1)
    guard !overflow, auth.generation == closedNext else { throw StoreFailure.corrupt }
    guard job.phase == "pending" || job.phase == "renamed" || job.phase == "barriers" else { throw StoreFailure.corrupt }
    let source = AccountLayout.accountDirectory(account)
    let destination = AccountLayout.trashEntry(job.trash)
    let identity = AccountLayout.trashIdentity(job.trash)
    var phase = job.phase
    if phase == "pending" {
      let markerPath = "\(source)/.signout"
      switch try sourceClaim(source, installation: job.installation, closed: job.closedGeneration, replacement: auth.installation, replacementGeneration: auth.generation) {
      case .owned:
        if try !markerEquals(markerPath, job.marker), try !files.exists(markerPath), try !files.exists(destination) {
          try files.write(Data(job.marker.utf8), to: markerPath)
        }
        if try markerEquals(markerPath, job.marker) {
          guard let sourceIdentity = files.directoryIdentity(source) else { throw StoreFailure.corrupt }
          try files.renameVerified(source, to: destination, device: sourceIdentity.device, inode: sourceIdentity.inode)
        }
      case .absent, .other:
        break
      case .unknown:
        throw StoreFailure.io("sign-out")
      }
      if try files.exists(destination) {
        if try files.exists(identity), try !recordedIdentityMatches(destination, identity: identity, marker: job.marker) {
          throw StoreFailure.corrupt
        }
        guard try destinationVerified(destination, identity: identity, marker: job.marker) else { throw StoreFailure.corrupt }
        phase = "renamed"
      } else if try sourceClaim(source, installation: job.installation, closed: job.closedGeneration, replacement: auth.installation, replacementGeneration: auth.generation) == .owned {
        throw StoreFailure.io("sign-out")
      } else if try sourceClaim(source, installation: job.installation, closed: job.closedGeneration, replacement: auth.installation, replacementGeneration: auth.generation) == .unknown {
        throw StoreFailure.io("sign-out")
      } else {
        phase = "done"
      }
      var updated = job
      updated.phase = phase == "done" ? "barriers" : phase
      auth.cleanup = phase == "done" ? nil : updated
      try writeAuth(account, &auth, mandatory: true)
      if phase == "done" {
        try clearSignOutReceipt(account)
        try files.syncParent(of: AccountLayout.authorizationRecord(account))
        return
      }
    }
    if phase == "renamed" {
      guard try files.exists(destination), try destinationVerified(destination, identity: identity, marker: job.marker) else {
        throw StoreFailure.corrupt
      }
      if try files.exists(AccountLayout.accounts) { try files.syncParent(of: source) }
      try files.syncParent(of: destination)
      phase = "barriers"
      var updated = job
      updated.phase = phase
      auth.cleanup = updated
      try writeAuth(account, &auth, mandatory: true)
    }
    if phase == "barriers" {
      switch try sourceClaim(source, installation: job.installation, closed: job.closedGeneration, replacement: auth.installation, replacementGeneration: auth.generation) {
      case .absent, .other:
        break
      case .owned, .unknown:
        throw StoreFailure.io("sign-out")
      }
      if try files.exists(destination) {
        guard let current = files.directoryIdentity(destination) else { throw StoreFailure.corrupt }
        let markerOK = try files.readChild(destination, ".signout").map { String(decoding: $0, as: UTF8.self) == job.marker } ?? false
        let identityOK = try recordedIdentityMatches(destination, identity: identity, marker: job.marker)
        if try files.exists(identity), !identityOK { throw StoreFailure.corrupt }
        guard markerOK || identityOK else { throw StoreFailure.corrupt }
        if try files.exists(identity), !identityOK { throw StoreFailure.corrupt }
        if markerOK && !identityOK { try persistDirectoryIdentity(destination, identity: identity, marker: job.marker) }
        guard try recordedIdentityMatches(destination, identity: identity, marker: job.marker) else { throw StoreFailure.corrupt }
        try files.removeVerifiedDirectory(destination, device: current.device, inode: current.inode)
      }
      guard try !files.exists(destination) else { throw StoreFailure.io("sign-out") }
      if try files.exists(identity) { try files.unlinkRegularFile(identity) }
      if try files.exists(AccountLayout.cleanupReceipt(account)) {
        try files.unlinkRegularFile(AccountLayout.cleanupReceipt(account))
      }
      auth.cleanup = nil
      try writeAuth(account, &auth, mandatory: true)
      try files.syncParent(of: AccountLayout.authorizationRecord(account))
    }
  }

  private enum SourceClaim {
    case absent
    case owned
    case other
    case unknown
  }

  private func sourceClaim(
    _ directory: String,
    installation: String,
    closed: UInt64,
    replacement: String?,
    replacementGeneration: UInt64? = nil
  ) throws -> SourceClaim {
    guard try files.exists(directory) else { return .absent }
    let path = "\(directory)/.generation"
    guard try files.exists(path) else { return .unknown }
    let text = String(decoding: try files.read(path, maximumBytes: 80), as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let parts = text.split(separator: " ")
    guard parts.count == 2, identityToken(String(parts[0])), let generation = UInt64(parts[1]), generation > 0 else {
      return .unknown
    }
    if String(parts[0]) == installation && generation == closed { return .owned }
    if let predecessor = try recordedPredecessor(directory),
      String(parts[0]) == predecessor.installation, generation == predecessor.generation {
      return .owned
    }
    if String(parts[0]) != installation, let replacement, String(parts[0]) == replacement,
      let replacementGeneration, generation == replacementGeneration {
      return .other
    }
    return .unknown
  }

  private func recordedPredecessor(_ directory: String) throws -> (installation: String, generation: UInt64)? {
    let hex = directory.split(separator: "/").last.map(String.init) ?? ""
    let path = "authorization/\(hex).predecessor"
    guard try files.exists(path) else { return nil }
    let parts = String(decoding: try files.read(path, maximumBytes: 80), as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .split(separator: " ")
    guard parts.count == 2, identityToken(String(parts[0])), let generation = UInt64(parts[1]), generation > 0 else { return nil }
    return (String(parts[0]), generation)
  }

  private func destinationVerified(_ destination: String, identity: String, marker: String) throws -> Bool {
    if try markerEquals("\(destination)/.signout", marker) { return true }
    return try recordedIdentityMatches(destination, identity: identity, marker: marker)
  }

  private func recordedIdentityMatches(_ destination: String, identity: String, marker: String) throws -> Bool {
    guard try files.exists(identity), let current = files.directoryIdentity(destination) else { return false }
    let text = String(decoding: try files.read(identity, maximumBytes: 160), as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let parts = text.split(separator: " ")
    guard parts.count == 3, parts[2] == Substring(marker),
      let device = UInt64(parts[0]), let inode = UInt64(parts[1])
    else { return false }
    return device == current.device && inode == current.inode
  }

  private func persistDirectoryIdentity(_ destination: String, identity: String, marker: String) throws {
    guard let current = files.directoryIdentity(destination) else { throw StoreFailure.corrupt }
    try files.write(Data("\(current.device) \(current.inode) \(marker)\n".utf8), to: identity)
  }

  private func installationGeneration(_ directory: String) throws -> UInt64? {
    let path = "\(directory)/.generation"
    guard try files.exists(path) else { return nil }
    let text = String(decoding: try files.read(path, maximumBytes: 32), as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return UInt64(text)
  }

  private struct InstallationBinding: Equatable {
    var installation: String
    var generation: UInt64
  }

  private func parseBinding(_ text: String) -> InstallationBinding? {
    let parts = text.split(separator: " ")
    guard parts.count == 2, identityToken(String(parts[0])), let generation = UInt64(parts[1]), generation > 0 else { return nil }
    return InstallationBinding(installation: String(parts[0]), generation: generation)
  }

  private func bindInstallation(
    _ account: AccountID,
    _ installation: String,
    generation: UInt64,
    seal: String?,
    force: Bool = false
  ) throws {
    let path = AccountLayout.generationFile(account)
    if !force, try files.exists(path) {
      let current = String(decoding: try files.read(path, maximumBytes: 80), as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      if !current.isEmpty { return }
    }
    if !force, seal == nil, (try? files.isRegularFile(AccountLayout.planFile(account))) == true { return }
    try files.write(Data("\(installation) \(generation)\n".utf8), to: path)
  }

  private func readBinding(_ account: AccountID) throws -> InstallationBinding? {
    let path = AccountLayout.generationFile(account)
    guard try files.exists(path) else { return nil }
    let text = String(decoding: try files.read(path, maximumBytes: 80), as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return parseBinding(text)
  }

  private func boundToSession(_ account: AccountID, auth: AccountAuth) throws -> Bool {
    guard auth.installation == state.installation, auth.generation == state.generation else { return false }
    guard try !signOutBlocked(account), try activationCurrent(account) else { return false }
    guard let binding = try readBinding(account) else { return false }
    return binding.installation == auth.installation && binding.generation == auth.generation
  }

  private func canAdmit(_ account: AccountID, profile: ProfileID, revision: String, generation: UInt64) throws -> Bool {
    guard try !signOutBlocked(account), try activationCurrent(account) else { return false }
    guard case .ready(let auth) = try loadAuth(account) else { return false }
    guard auth.installation == state.installation, auth.generation == generation else { return false }
    guard let entry = auth.profiles[profile.rawValue], !entry.removed, entry.revision == revision else { return false }
    if auth.seal == nil { return true }
    guard let binding = try readBinding(account) else { return false }
    return binding.installation == auth.installation && binding.generation == auth.generation
  }

  private func planSuccessor(_ account: AccountID) throws -> String? {
    let path = AccountLayout.planTransition(account)
    guard try files.exists(path) else { return nil }
    let parts = String(decoding: try files.read(path, maximumBytes: 160), as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .split(separator: " ")
    guard parts.count == 2, digestToken(parts[1]) else { return nil }
    return String(parts[1])
  }

  private var activationIdentity = ""

  private func claimActivation(_ account: AccountID, installation: String) throws {
    let id = UUID().uuidString.lowercased()
    activationIdentity = id
    try files.write(Data("\(id) \(account.rawValue) \(installation) active\n".utf8), to: AccountLayout.sessionOwner())
  }

  private func readActivation() throws -> (id: String, account: String, installation: String, state: String)? {
    let path = AccountLayout.sessionOwner()
    guard try files.exists(path) else { return nil }
    let parts = String(decoding: try files.read(path, maximumBytes: 220), as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .split(separator: " ")
      .map(String.init)
    guard parts.count == 4, identityToken(parts[0]), identityToken(parts[2]) else { return nil }
    return (parts[0], parts[1], parts[2], parts[3])
  }

  private func activationCurrent(_ account: AccountID) throws -> Bool {
    guard let record = try readActivation() else { return false }
    return record.state == "active" && record.id == activationIdentity && record.account == account.rawValue
  }

  private func activationSuperseded(_ account: AccountID) throws -> Bool {
    guard let record = try readActivation() else { return false }
    return record.state == "active" && record.account == account.rawValue && record.id != activationIdentity
  }

  private func signOutBlocked(_ account: AccountID) throws -> Bool {
    if try files.exists(AccountLayout.cleanupReceipt(account)) { return true }
    if case .ready(let auth) = try loadAuth(account), auth.cleanup != nil { return true }
    return false
  }

  private func resumeSignOutIntent(_ account: AccountID) throws {
    guard let intent = try readSignOutIntent(account) else { return }
    switch try loadAuth(account) {
    case .ready(var auth):
      if auth.installation != intent.installation { return }
      if let job = auth.cleanup {
        guard job.installation == intent.installation,
          job.closedGeneration == intent.closedGeneration,
          job.marker == intent.marker
        else { throw StoreFailure.corrupt }
        try runCleanup(account, auth: &auth, job: job)
        return
      }
      let closedNext = intent.closedGeneration + 1
      if auth.generation == intent.closedGeneration {
        let (bumped, overflow) = auth.generation.addingReportingOverflow(1)
        if overflow || bumped > UInt64(Int.max) { throw StoreFailure.io("generation") }
        auth.generation = bumped
        auth.cleanup = intent
        try writeAuth(account, &auth, mandatory: true)
        guard case .ready(var latest) = try loadAuth(account) else { throw StoreFailure.io("sign-out") }
        try runCleanup(account, auth: &latest, job: intent)
      } else if auth.generation == closedNext {
        let source = AccountLayout.accountDirectory(account)
        let claim = try sourceClaim(source, installation: intent.installation, closed: intent.closedGeneration, replacement: auth.installation, replacementGeneration: auth.generation)
        if claim == .absent || claim == .other { try clearSignOutReceipt(account) }
      }
    case .absent, .lost, .unreadable, .unavailable:
      return
    }
  }

  private func readSignOutIntent(_ account: AccountID) throws -> SignOutJob? {
    let path = AccountLayout.cleanupReceipt(account)
    guard try files.exists(path), let object = try? strictObject(path) else { return nil }
    guard JSON.string(object["account"] ?? NSNull()) == account.rawValue,
      let installation = JSON.string(object["installation"] ?? NSNull()), identityToken(installation),
      let closed = JSON.integer(object["closedGeneration"] ?? NSNull()), closed >= 0,
      let trash = JSON.string(object["trash"] ?? NSNull()),
      let marker = JSON.string(object["marker"] ?? NSNull()), identityToken(marker),
      let phase = JSON.string(object["phase"] ?? NSNull())
    else { return nil }
    return SignOutJob(
      account: account.rawValue,
      trash: trash,
      marker: marker,
      phase: phase,
      closedGeneration: UInt64(closed),
      installation: installation
    )
  }

  private func preflightSignOut(_ account: AccountID, _ auth: AccountAuth, _ job: SignOutJob) throws {
    for phase in ["pending", "renamed", "barriers"] {
      var copy = auth
      var phased = job
      phased.phase = phase
      copy.cleanup = phased
      guard copy.generation <= UInt64(Int.max), copy.transition <= UInt64(Int.max) else { throw StoreFailure.io("generation") }
      let data = try JSON.data(from: copy.object())
      guard data.count <= recordLimit(profileCount: copy.profiles.count, mandatory: true) else { throw StoreFailure.io("size") }
      guard AccountAuth(validating: data, account: account) != nil else { throw StoreFailure.corrupt }
    }
  }

  private func writeSignOutReceipt(_ account: AccountID, _ job: SignOutJob) throws {
    if let existing = try readSignOutIntent(account) {
      if existing.installation == job.installation,
        existing.closedGeneration == job.closedGeneration,
        existing.marker == job.marker,
        existing.trash == job.trash {
        return
      }
      throw StoreFailure.io("sign-out")
    }
    guard job.closedGeneration <= UInt64(Int.max) else { throw StoreFailure.io("generation") }
    let object: [String: Any] = [
      "account": job.account,
      "installation": job.installation,
      "closedGeneration": Int(job.closedGeneration),
      "trash": job.trash,
      "marker": job.marker,
      "phase": job.phase,
    ]
    try writeJSON(object, AccountLayout.cleanupReceipt(account))
  }

  private func clearSignOutReceipt(_ account: AccountID) throws {
    if try files.exists(AccountLayout.cleanupReceipt(account)) {
      try files.unlinkRegularFile(AccountLayout.cleanupReceipt(account))
    }
  }

  private struct PendingTransition {
    var generation: UInt64
    var transition: UInt64
    var installation: String
    var digest: String
    var predecessor: String
  }

  private func digestToken(_ value: Substring) -> Bool {
    value.count == 64 && value.allSatisfy { $0.isNumber || ("a"..."f").contains($0) }
  }

  private func readPending(_ account: AccountID) throws -> PendingTransition? {
    let path = AccountLayout.authorizationPending(account)
    guard try files.exists(path) else { return nil }
    let text = String(decoding: try files.read(path, maximumBytes: 320), as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let parts = text.split(separator: " ")
    guard parts.count == 5,
      let generation = UInt64(parts[0]),
      let transition = UInt64(parts[1]),
      identityToken(String(parts[2])),
      digestToken(parts[3]),
      digestToken(parts[4]) || parts[4] == "absent"
    else { return nil }
    return PendingTransition(
      generation: generation,
      transition: transition,
      installation: String(parts[2]),
      digest: String(parts[3]),
      predecessor: String(parts[4])
    )
  }

  private func writePending(_ account: AccountID, _ pending: PendingTransition) throws {
    let text = "\(pending.generation) \(pending.transition) \(pending.installation) \(pending.digest) \(pending.predecessor)\n"
    try files.write(Data(text.utf8), to: AccountLayout.authorizationPending(account))
  }

  private func settlePublishedPlan(_ account: AccountID) throws -> Bool {
    try withAuth(account) {
      switch try loadAuth(account) {
      case .ready(var auth):
        try settlePlanTransition(account, auth: &auth)
        return true
      case .unavailable:
        return false
      case .absent, .lost, .unreadable:
        return true
      }
    }
  }

  private func settlePlanTransition(_ account: AccountID, auth: inout AccountAuth) throws {
    let path = AccountLayout.planTransition(account)
    guard try files.exists(path) else { return }
    let parts = String(decoding: try files.read(path, maximumBytes: 220), as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .split(separator: " ")
      .map(String.init)
    guard parts.count == 4, parts[2] == auth.installation, UInt64(parts[3]) == auth.generation else { return }
    let plan = AccountLayout.planFile(account)
    guard try files.exists(plan) else { return }
    let hash = SHA256.hex(of: try files.read(plan, maximumBytes: PlanLimits.encodedBytes))
    if hash == parts[1] {
      auth.seal = hash
      try writeAuth(account, &auth, mandatory: true)
      try bindInstallation(account, auth.installation, generation: auth.generation, seal: hash, force: true)
      try files.unlinkRegularFile(path)
    } else if hash == parts[0] {
      try files.unlinkRegularFile(path)
    }
  }

  private func prepareAuth(_ account: AccountID, _ auth: inout AccountAuth) throws {
    var probe = auth
    if try readPending(account) == nil {
      let (next, overflow) = try currentTransition(account).addingReportingOverflow(1)
      if overflow || next > UInt64(Int.max) { throw StoreFailure.io("generation") }
      probe.transition = next
    }
    let data = try JSON.data(from: probe.object())
    guard data.count <= recordLimit(profileCount: probe.profiles.count, mandatory: true) else { throw StoreFailure.io("size") }
    guard AccountAuth(validating: data, account: account) != nil else { throw StoreFailure.corrupt }
  }

  private func markerEquals(_ path: String, _ marker: String) throws -> Bool {
    guard try files.exists(path) else { return false }
    return String(decoding: try files.read(path, maximumBytes: 80), as: UTF8.self) == marker
  }

  private func isIdentity(_ value: String) -> Bool {
    identityToken(value)
  }

  private func recordBaseline(
    _ account: AccountID,
    profile: ProfileID?,
    revision: String,
    generation: UInt64,
    reason: String
  ) throws {
    guard let profile, case .ready(var auth) = try loadAuth(account) else { throw StoreFailure.io("read") }
    guard auth.installation == state.installation, auth.generation == generation, var entry = auth.profiles[profile.rawValue], !entry.removed, entry.revision == revision else {
      throw StoreFailure.io("activation")
    }
    let stored = redactedReason(reason)
    guard stored.utf8.count <= 64 else { throw StoreFailure.io("size") }
    entry.baseline = stored
    entry.baselineRevision = revision
    auth.profiles[profile.rawValue] = entry
    try writeAuth(account, &auth, mandatory: true)
  }

  private func retireBaseline(
    _ account: AccountID,
    auth: inout AccountAuth,
    profile: ProfileID,
    revision: String,
    generation: UInt64
  ) throws {
    guard auth.installation == state.installation, auth.generation == generation, var entry = auth.profiles[profile.rawValue], entry.revision == revision else {
      throw StoreFailure.io("activation")
    }
    entry.baseline = nil
    entry.baselineRevision = nil
    auth.profiles[profile.rawValue] = entry
    try writeAuth(account, &auth)
  }

  private func loadAuth(_ account: AccountID) throws -> AuthLoad {
    let path = AccountLayout.authorizationRecord(account)
    let present: Bool
    do {
      present = try files.exists(path)
    } catch {
      return .unavailable
    }
    if !present {
      do {
        switch try evidenceMark(account) {
        case .none, .empty:
          if try retainedInstallation(account) { return .lost }
          return .absent
        case .value, .corrupt:
          return .lost
        }
      } catch {
        return .unavailable
      }
    }
    do {
      let data = try files.read(path, maximumBytes: PlanLimits.maxFileBytes)
      guard let auth = AccountAuth(validating: data, account: account) else { return .unreadable }
      if data.count > recordLimit(profileCount: auth.profiles.count, mandatory: true) { return .unreadable }
      if let pending = try readPending(account) {
        let digest = SHA256.hex(of: data)
        if auth.generation == pending.generation,
          auth.transition == pending.transition,
          auth.installation == pending.installation,
          digest == pending.digest,
          try permittedAdvance(account, pending: pending) {
          try storeHighWater(account, generation: auth.generation, transition: auth.transition)
          return .ready(auth)
        }
        if digest == pending.predecessor,
          case .value(let generation, let transition) = try evidenceMark(account),
          auth.generation == generation, auth.transition == transition {
          return .ready(auth)
        }
        return .lost
      }
      switch try evidenceMark(account) {
      case .value(let generation, let transition)
        where auth.generation == generation && auth.transition == transition:
        return .ready(auth)
      default:
        return .lost
      }
    } catch let error as StoreFailure {
      if case .io(let reason) = error, reason == "missing" || reason.hasPrefix("missing") { return .lost }
      if case .io(let reason) = error, reason == "size" { return .unreadable }
      return .unavailable
    } catch {
      return .unavailable
    }
  }

  private func predecessorDigest(_ account: AccountID) throws -> String {
    let path = AccountLayout.authorizationRecord(account)
    if try !files.exists(path) { return "absent" }
    return SHA256.hex(of: try files.read(path, maximumBytes: PlanLimits.maxFileBytes))
  }

  private func permittedAdvance(_ account: AccountID, pending: PendingTransition) throws -> Bool {
    guard pending.transition > 0 else { return false }
    switch try evidenceMark(account) {
    case .value(let generation, let transition):
      let already = pending.generation == generation && pending.transition == transition
      let ordinary = pending.generation == generation && pending.transition == transition + 1
      let signedOut = pending.generation == generation + 1 && pending.transition == transition + 1
      return already || ordinary || signedOut
    case .none, .empty:
      return pending.generation == 1 && pending.transition == 1
    case .corrupt:
      return false
    }
  }

  private func settlePending(_ account: AccountID) throws {
    guard let pending = try readPending(account) else { return }
    let path = AccountLayout.authorizationRecord(account)
    let onDisk: Data?
    if try files.exists(path) {
      onDisk = try files.read(path, maximumBytes: PlanLimits.maxFileBytes)
    } else {
      onDisk = nil
    }
    let digest = onDisk.map { SHA256.hex(of: $0) }
    if digest == pending.digest {
      try storeHighWater(account, generation: pending.generation, transition: pending.transition)
      try files.unlinkRegularFile(AccountLayout.authorizationPending(account))
      return
    }
    if (digest == nil && pending.predecessor == "absent") || digest == pending.predecessor {
      if try files.exists(AccountLayout.authorizationPending(account)) {
        try files.unlinkRegularFile(AccountLayout.authorizationPending(account))
      }
      return
    }
    throw StoreFailure.io("lost")
  }

  private func writeAuth(_ account: AccountID, _ auth: inout AccountAuth, mandatory: Bool = true) throws {
    if try readPending(account) != nil {
      try settlePending(account)
    }
    var createdPending = false
    if try readPending(account) == nil {
      let (next, overflow) = try currentTransition(account).addingReportingOverflow(1)
      if overflow || next > UInt64(Int.max) { throw StoreFailure.io("generation") }
      auth.transition = next
    }
    guard auth.generation <= UInt64(Int.max), auth.transition <= UInt64(Int.max), auth.grantVersion <= UInt64(Int.max) else {
      throw StoreFailure.io("generation")
    }
    let data = try JSON.data(from: auth.object())
    guard data.count <= recordLimit(profileCount: auth.profiles.count, mandatory: mandatory) else { throw StoreFailure.io("size") }
    guard AccountAuth(validating: data, account: account) != nil else { throw StoreFailure.corrupt }
    let digest = SHA256.hex(of: data)
    let predecessor = try predecessorDigest(account)
    let pending = PendingTransition(generation: auth.generation, transition: auth.transition, installation: auth.installation, digest: digest, predecessor: predecessor)
    if try readPending(account) == nil {
      try writePending(account, pending)
      createdPending = true
    } else {
      try writePending(account, pending)
    }
    do {
      try files.write(data, to: AccountLayout.authorizationRecord(account), maximumBytes: PlanLimits.maxFileBytes)
      try storeHighWater(account, generation: auth.generation, transition: auth.transition)
      if try files.exists(AccountLayout.authorizationPending(account)) {
        try files.unlinkRegularFile(AccountLayout.authorizationPending(account))
      }
    } catch {
      let readback = try? files.read(AccountLayout.authorizationRecord(account), maximumBytes: PlanLimits.maxFileBytes)
      let published = readback.map { SHA256.hex(of: $0) == digest } ?? false
      if createdPending, readback != nil, !published, try files.exists(AccountLayout.authorizationPending(account)) {
        try? files.unlinkRegularFile(AccountLayout.authorizationPending(account))
      }
      throw error
    }
  }

  private enum EvidenceMark {
    case none
    case empty
    case value(generation: UInt64, transition: UInt64)
    case corrupt
  }

  private func evidenceMark(_ account: AccountID) throws -> EvidenceMark {
    let high = try storedMark(AccountLayout.authorizationHigh(account))
    var lock = try storedMark(AccountLayout.authorizationLock(account))
    if case .empty = lock, !priorLock { lock = .none }
    switch (high, lock) {
    case (.corrupt, _), (_, .corrupt):
      return .corrupt
    case (.value(let leftGeneration, let leftTransition), .value(let rightGeneration, let rightTransition)):
      return .value(generation: max(leftGeneration, rightGeneration), transition: max(leftTransition, rightTransition))
    case (.value, .none), (.value, .empty):
      return high
    case (.none, .value), (.empty, .value):
      return lock
    case (.empty, _), (_, .empty):
      return .empty
    default:
      return .none
    }
  }

  private func storedMark(_ path: String) throws -> EvidenceMark {
    guard try files.exists(path) else { return .none }
    return parseEvidence(try files.read(path, maximumBytes: 64))
  }

  private func parseEvidence(_ data: Data) -> EvidenceMark {
    if data.isEmpty { return .empty }
    guard let text = String(data: data, encoding: .utf8) else { return .corrupt }
    let body = text.hasSuffix("\n") ? String(text.dropLast()) : text.trimmingCharacters(in: .whitespacesAndNewlines)
    let parts = body.split(separator: " ", omittingEmptySubsequences: false)
    if parts.count == 1, let generation = fixedCounter(parts[0]) {
      return .value(generation: generation, transition: 0)
    }
    guard parts.count == 2, let generation = fixedCounter(parts[0]), let transition = fixedCounter(parts[1]) else {
      return .corrupt
    }
    return .value(generation: generation, transition: transition)
  }

  private func fixedCounter(_ token: Substring) -> UInt64? {
    guard token.count == 20, token.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
    return UInt64(token)
  }

  private func currentTransition(_ account: AccountID) throws -> UInt64 {
    switch try evidenceMark(account) {
    case .value(_, let transition):
      return transition
    case .none:
      return 0
    case .empty:
      if try retainedInstallation(account) { throw StoreFailure.io("read") }
      return 0
    case .corrupt:
      throw StoreFailure.io("read")
    }
  }

  private func retainedInstallation(_ account: AccountID) throws -> Bool {
    if (try? files.isRegularFile(AccountLayout.planFile(account))) == true { return true }
    if try files.exists(AccountLayout.generationFile(account)) { return true }
    return false
  }

  private enum CounterAcceptance {
    case exact
    case pending
    case rejected
  }

  private func counterAcceptance(_ auth: AccountAuth, generation: UInt64, transition: UInt64) throws -> CounterAcceptance {
    if auth.generation == generation && auth.transition == transition { return .exact }
    let (nextTransition, transitionOverflow) = transition.addingReportingOverflow(1)
    let (nextGeneration, generationOverflow) = generation.addingReportingOverflow(1)
    if transitionOverflow || generationOverflow { return .rejected }
    if auth.transition == nextTransition && (auth.generation == generation || auth.generation == nextGeneration) {
      return .pending
    }
    return .rejected
  }

  private func recordLimit(profileCount: Int, mandatory: Bool = true) -> Int {
    let profiles = max(profileCount, 1)
    let mandatoryRoom = Self.cleanupReserve + 128 + 64
    if mandatory { return PlanLimits.maxFileBytes - mandatoryRoom }
    return PlanLimits.maxFileBytes - mandatoryRoom - (profiles * Self.baselineReserve)
  }

  private func strictObject(_ relative: String) throws -> [String: Any] {
    let data = try files.read(relative, maximumBytes: PlanLimits.maxFileBytes)
    guard let scanned = try? JSONScan.scan(data), !scanned.duplicateKeys else { throw StoreFailure.corrupt }
    guard let object = try JSON.object(JSON.value(from: data)) else { throw StoreFailure.corrupt }
    if object.keys.contains("generation") {
      guard let literal = scanned.rootIntegers["generation"], let value = UInt64(literal), String(value) == literal else {
        throw StoreFailure.corrupt
      }
      _ = value
    }
    return object
  }

  private func storeHighWater(_ account: AccountID, generation: UInt64, transition: UInt64) throws {
    switch try evidenceMark(account) {
    case .corrupt:
      throw StoreFailure.io("read")
    case .empty where priorLock:
      if try retainedInstallation(account) { throw StoreFailure.io("read") }
    case .value(let storedGeneration, let storedTransition):
      if generation < storedGeneration || transition < storedTransition { throw StoreFailure.io("generation") }
    case .none, .empty:
      break
    }
    let text = padded(generation) + " " + padded(transition) + "\n"
    let data = Data(text.utf8)
    let lock = AccountLayout.authorizationLock(account)
    if try files.exists(lock) {
      try files.writeNoTruncate(data, to: lock, maximumBytes: 64)
    } else {
      try files.write(data, to: lock, maximumBytes: 64)
    }
    let high = AccountLayout.authorizationHigh(account)
    if try files.exists(high) {
      try files.writeNoTruncate(data, to: high, maximumBytes: 64)
    } else {
      try files.write(data, to: high, maximumBytes: 64)
    }
  }

  private func padded(_ value: UInt64) -> String {
    let digits = String(value)
    return String(repeating: "0", count: max(0, 20 - digits.count)) + digits
  }

  private func releaseOwnedStage(_ attempt: AttemptID, held: HeldWrite, path: String) {
    let matches = files.heldMatches(held, path)
    if matches {
      releaseStaging(attempt)
      return
    }
    staging[attempt.raw] = nil
    stageIdentity[attempt.raw] = nil
    LiveTemps.shared.release(path, store)
  }

  private func revisionNewer(_ selected: String, than baseline: String) -> Bool {
    guard let next = canonicalRevision(selected).flatMap(Int.init),
      let previous = canonicalRevision(baseline).flatMap(Int.init)
    else { return false }
    return next > previous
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

}


private struct Active {
  var token: UInt64 = 0
  var accountID: AccountID?
  var profileID: ProfileID?
  var revision: String = ""
  var removed = false
  var generation: UInt64 = 0
  var transition: UInt64 = 0
  var grantVersion: UInt64 = 0
  var installation: String = ""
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
  case lost
  case unavailable
}

func canonicalRevisionString(_ revision: String) -> String? {
  guard let value = Int(revision), value >= 0, String(value) == revision else { return nil }
  return revision
}

func identityToken(_ value: String) -> Bool {
  let parts = value.split(separator: "-", omittingEmptySubsequences: false)
  let lengths = [8, 4, 4, 4, 12]
  guard parts.count == lengths.count else { return false }
  return zip(parts, lengths).allSatisfy { part, length in
    part.count == length && part.allSatisfy { scalar in
      scalar.isASCII && (scalar.isNumber || ("a"..."f").contains(scalar))
    }
  }
}

func generationToken(_ data: Data) -> UInt64? {
  rootCounter(data, key: "generation")
}

func transitionToken(_ data: Data) -> UInt64? {
  rootCounter(data, key: "transition")
}

func redactedReason(_ reason: String) -> String {
  let lowered = reason.lowercased()
  if lowered.contains("profiles/") || lowered.contains("profiles.") { return "private-profile" }
  if publicReason(reason) { return reason }
  if reason.hasPrefix("missing-field:") { return "missing-field" }
  if reason.hasPrefix("hash-mismatch:") { return "hash-mismatch" }
  if reason.hasPrefix("size-mismatch:") { return "size-mismatch" }
  if reason.hasPrefix("bad-artifact-path:") { return "bad-artifact-path" }
  if reason.hasPrefix("alias:") { return "alias" }
  return "rejected"
}

private let publicCodes: Set<String> = [
  "alias", "ambiguous-profile", "bad-artifact-path", "duplicate-key", "hash-mismatch", "invalid-plan",
  "missing-field", "older-version", "private-profile", "profile-unavailable", "rejected", "size-mismatch",
  "stale-revision", "transport-unavailable", "unreadable-manifest", "unreadable-profile",
]
private let publicDetails: Set<String> = ["plan"]

private func publicReason(_ reason: String) -> Bool {
  let parts = reason.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
  guard let code = parts.first, publicCodes.contains(code) else { return false }
  if parts.count == 1 { return true }
  return publicDetails.contains(parts[1])
}

private func rootCounter(_ data: Data, key: String) -> UInt64? {
  guard let scanned = try? JSONScan.scan(data), let literal = scanned.rootIntegers[key], let value = UInt64(literal) else {
    return nil
  }
  return String(value) == literal ? value : nil
}

struct ProfileAuth {
  var revision: String
  var removed: Bool
  var baseline: String?
  var baselineRevision: String?
}

struct AccountAuth {
  var generation: UInt64
  var transition: UInt64
  var grantVersion: UInt64
  var installation: String
  var profiles: [String: ProfileAuth]
  var cleanup: SignOutJob?
  var seal: String?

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
    var object: [String: Any] = [
      "generation": Int(generation),
      "transition": Int(transition),
      "grantVersion": Int(grantVersion),
      "installation": installation,
      "profiles": encoded,
    ]
    if let seal { object["seal"] = seal }
    if let cleanup {
      object["cleanup"] = [
        "account": cleanup.account,
        "trash": cleanup.trash,
        "marker": cleanup.marker,
        "phase": cleanup.phase,
        "closedGeneration": Int(cleanup.closedGeneration),
        "installation": cleanup.installation,
      ]
    }
    return object
  }

  init(
    generation: UInt64,
    transition: UInt64,
    grantVersion: UInt64 = 0,
    installation: String,
    profiles: [String: ProfileAuth],
    cleanup: SignOutJob?,
    seal: String? = nil
  ) {
    self.generation = generation
    self.transition = transition
    self.grantVersion = grantVersion
    self.installation = installation
    self.profiles = profiles
    self.cleanup = cleanup
    self.seal = seal
  }

  init?(validating data: Data, account: AccountID) {
    guard let scanned = try? JSONScan.scan(data), !scanned.duplicateKeys else { return nil }
    guard let token = rootCounter(data, key: "generation"), let transition = rootCounter(data, key: "transition") else { return nil }
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let generation = JSON.integer(object["generation"] ?? NSNull()), generation >= 0,
      UInt64(generation) == token,
      let transitionValue = JSON.integer(object["transition"] ?? NSNull()), transitionValue >= 0,
      UInt64(transitionValue) == transition,
      let profiles = object["profiles"] as? [String: Any],
      let installation = JSON.string(object["installation"] ?? NSNull()), identityToken(installation)
    else { return nil }
    var decoded: [String: ProfileAuth] = [:]
    for (name, value) in profiles {
      guard ProfileID(name) != nil, let entry = value as? [String: Any],
        let revision = JSON.string(entry["revision"] ?? NSNull()), canonicalRevisionString(revision) != nil,
        let removed = JSON.boolean(entry["removed"] ?? NSNull())
      else { return nil }
      let hasBaseline = entry.keys.contains("baseline") || entry.keys.contains("baselineRevision")
      let baseline = JSON.string(entry["baseline"] ?? NSNull())
      let baselineRevision = JSON.string(entry["baselineRevision"] ?? NSNull())
      if hasBaseline {
        guard let baseline, let baselineRevision, baselineRevision == revision, canonicalRevisionString(baselineRevision) != nil else { return nil }
        decoded[name] = ProfileAuth(revision: revision, removed: removed, baseline: baseline, baselineRevision: baselineRevision)
      } else {
        decoded[name] = ProfileAuth(revision: revision, removed: removed, baseline: nil, baselineRevision: nil)
      }
    }
    let cleanup: SignOutJob?
    if object.keys.contains("cleanup") {
      guard let raw = object["cleanup"] as? [String: Any],
        let recorded = JSON.string(raw["account"] ?? NSNull()), recorded == account.rawValue,
        let closed = JSON.integer(raw["closedGeneration"] ?? NSNull()), closed >= 0,
        let trash = JSON.string(raw["trash"] ?? NSNull()), trash == "\(AccountLayout.encode(recorded))-\(closed)",
        let marker = JSON.string(raw["marker"] ?? NSNull()), identityToken(marker),
        let phase = JSON.string(raw["phase"] ?? NSNull()),
        phase == "pending" || phase == "renamed" || phase == "barriers"
      else { return nil }
      let jobInstallation = JSON.string(raw["installation"] ?? NSNull()) ?? installation
      guard identityToken(jobInstallation) else { return nil }
      cleanup = SignOutJob(
        account: recorded,
        trash: trash,
        marker: marker,
        phase: phase,
        closedGeneration: UInt64(closed),
        installation: jobInstallation
      )
    } else {
      cleanup = nil
    }
    let seal = JSON.string(object["seal"] ?? NSNull())
    if object.keys.contains("seal") {
      guard let seal, seal.count == 64, seal.allSatisfy({ $0.isNumber || ("a"..."f").contains($0) }) else { return nil }
    }
    self.generation = UInt64(generation)
    self.transition = UInt64(transitionValue)
    if object.keys.contains("grantVersion") {
      guard let literal = scanned.rootIntegers["grantVersion"], let value = UInt64(literal), String(value) == literal else { return nil }
      self.grantVersion = value
    } else {
      self.grantVersion = 0
    }
    self.installation = installation
    self.profiles = decoded
    self.cleanup = cleanup
    self.seal = seal
  }
}

struct SignOutJob: Equatable {
  var account: String
  var trash: String
  var marker: String
  var phase: String
  var closedGeneration: UInt64
  var installation: String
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
      _ = removals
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
