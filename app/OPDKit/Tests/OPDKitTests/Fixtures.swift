import Foundation
@testable import OPDKit
import Testing

let knownTrack = Data(#"{"tle":{"line1":"1","line2":"2"},"tle_epoch":"2026-12-03T00:00:00Z"}"#.utf8)
let knownTrackSHA = "eb9b3d7c6d8e1f8f814903204c2c7d05955030cdcbca29d67a3716f2590a6cdd"
let epoch = Date(timeIntervalSince1970: 1_700_000_000)

struct PublishedFixture {
  var version: PlanVersion
  var manifest: Data
  var artifacts: [String: Data]
  var paths: [String]
  var profile: Data
}

func publishedPlan(version raw: String, profile: Data, track: Data = knownTrack) throws -> PublishedFixture {
  let version = try #require(PlanVersion(raw))
  let trackSHA = track == knownTrack ? knownTrackSHA : SHA256.hex(of: track)
  let files: [(String, Data)] = [
    ("passes.json", Data("[]".utf8)),
    ("status.json", Data(#"{"ok":true}"#.utf8)),
    ("targets.json", Data("[]".utf8)),
    ("top5.json", Data("[]".utf8)),
    ("top_24h.json", Data("[]".utf8)),
    ("track.json", track),
    ("tracked.json", Data(#"{"objects":[]}"#.utf8)),
  ]
  var artifacts: [String: [String: Any]] = [:]
  var bodies: [String: Data] = [:]
  for (name, body) in files {
    let path = "v/\(version.rawValue)/\(name)"
    let sha = name == "track.json" ? trackSHA : SHA256.hex(of: body)
    artifacts[name.replacingOccurrences(of: ".json", with: "")] = [
      "bytes": body.count,
      "path": path,
      "sha256": sha,
    ]
    bodies[path] = body
  }
  let manifestObject: [String: Any] = [
    "artifacts": artifacts,
    "build_version": "test",
    "cloud_composite_hour": "2026-12-03T00:00:00Z",
    "freshness": ["cloud_hours": 1, "ok": true, "tle_hours": 1],
    "generated_at": "2026-12-03T00:00:00Z",
    "target_data_version": "v1",
    "tle_epoch": "2026-12-03T00:00:00Z",
    "version": version.rawValue,
  ]
  return PublishedFixture(
    version: version,
    manifest: try JSONSerialization.data(withJSONObject: manifestObject, options: [.sortedKeys]),
    artifacts: bodies,
    paths: bodies.keys.sorted(),
    profile: profile
  )
}

func profileBody(
  _ ids: [String],
  profile: String = "alpha",
  removed: [String] = [],
  updatedAt: String = "2026-12-03T00:00:00.123Z"
) -> Data {
  let targets = ids.map { id in
    #"{"createdAt":"\#(updatedAt)","id":"personal:\#(profile):\#(id)","lat":12.5,"lon":40.25,"name":"\#(id)","priority":5}"#
  }.joined(separator: ",")
  let removedIDs = removed.map { "\"\($0)\"" }.joined(separator: ",")
  return Data(
    #"{"removedCuratedIds":[\#(removedIDs)],"removedCuratedUpdatedAt":"\#(updatedAt)","targets":[\#(targets)]}"#.utf8
  )
}

func tamperedTrack() throws -> Data {
  var bad = knownTrack
  let marker = Data("\"line1\":\"".utf8)
  let range = try #require(knownTrack.range(of: marker))
  bad[range.upperBound] = UInt8(ascii: "9")
  return bad
}

actor FixtureTransport: PlanTransport {
  private struct Slot: Sendable {
    var manifest: Data
    var artifacts: [String: Data]
    var profiles: [String: Result<Data, PlanTransportError>]
    var authorization: AccountAuthorization
  }

  private var slots: [String: Slot] = [:]
  private var manifestCount = 0
  private var artifactCount = 0
  private var profileCount = 0
  private var manifestError: PlanTransportError?
  private var beforeProfile: (@Sendable () async -> Void)?
  private var holdManifest = false
  private var manifestHeld = false
  private var releaseManifestHold: CheckedContinuation<Void, Never>?
  private var holdProfile = false
  private var held = false
  private var releaseHold: CheckedContinuation<Void, Never>?

  func prepare(
    _ fixture: PublishedFixture,
    account: AccountID,
    profile: ProfileID,
    body: Data? = nil,
    grants: [ProfileID]? = nil,
    revision: String = "1"
  ) {
    var slot = slots[account.rawValue] ?? Slot(
      manifest: fixture.manifest,
      artifacts: fixture.artifacts,
      profiles: [:],
      authorization: AccountAuthorization(revision: revision, profileIDs: grants ?? [profile])
    )
    slot.manifest = fixture.manifest
    slot.artifacts = fixture.artifacts
    slot.profiles[profile.rawValue] = .success(body ?? fixture.profile)
    slot.authorization = AccountAuthorization(revision: revision, profileIDs: grants ?? [profile])
    slots[account.rawValue] = slot
    manifestError = nil
  }

  func failManifest(_ error: PlanTransportError) {
    manifestError = error
  }

  func setProfile(_ result: Result<Data, PlanTransportError>, account: AccountID, profile: ProfileID) {
    slots[account.rawValue]?.profiles[profile.rawValue] = result
  }

  func setBeforeProfile(_ hook: (@Sendable () async -> Void)?) {
    beforeProfile = hook
  }

  func armProfileHold() {
    holdProfile = true
  }

  func isProfileHeld() -> Bool {
    held
  }

  func releaseProfile() {
    held = false
    releaseHold?.resume()
    releaseHold = nil
  }

  func armManifestHold() {
    holdManifest = true
  }

  func isManifestHeld() -> Bool {
    manifestHeld
  }

  func releaseManifest() {
    manifestHeld = false
    releaseManifestHold?.resume()
    releaseManifestHold = nil
  }

  func authorization(for account: AccountID) async throws -> AccountAuthorization {
    guard let slot = slots[account.rawValue] else { throw PlanTransportError.unavailable }
    return slot.authorization
  }

  func manifest(for account: AccountID) async throws -> Data {
    manifestCount += 1
    if holdManifest {
      holdManifest = false
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        releaseManifestHold = continuation
        manifestHeld = true
      }
    }
    if let manifestError { throw manifestError }
    guard let slot = slots[account.rawValue] else { throw PlanTransportError.unavailable }
    return slot.manifest
  }

  func artifact(for account: AccountID, path: String) async throws -> Data {
    artifactCount += 1
    guard let body = slots[account.rawValue]?.artifacts[path] else { throw PlanTransportError.unavailable }
    return body
  }

  func profileState(for account: AccountID, profile: ProfileID) async throws -> Data {
    let snapshot = slots[account.rawValue]?.profiles[profile.rawValue] ?? .failure(.notFound)
    if let hook = beforeProfile {
      beforeProfile = nil
      await hook()
    }
    if holdProfile {
      holdProfile = false
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        releaseHold = continuation
        held = true
      }
    }
    profileCount += 1
    return try snapshot.get()
  }

  func counts() -> (manifest: Int, artifact: Int, profile: Int) {
    (manifestCount, artifactCount, profileCount)
  }
}

struct OpenedStore {
  var url: URL
  var root: DirectoryFileRoot
  var clock: ManualClock
  var store: PlanStore
  var gate: StorageGate

  static func make(available: Bool = true) throws -> OpenedStore {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("opd-\(UUID().uuidString)")
    let gate = StorageGate(available)
    let root = DirectoryFileRoot(root: url, availability: gate)
    let clock = ManualClock(epoch)
    return OpenedStore(url: url, root: root, clock: clock, store: PlanStore(root: root, clock: clock), gate: gate)
  }

  func close() {
    try? FileManager.default.removeItem(at: url)
  }
}

func generationVersions(url: URL, account: AccountID) throws -> Set<String> {
  let directory = url.appendingPathComponent(AccountLayout.generations(account))
  guard FileManager.default.fileExists(atPath: directory.path) else { return [] }
  var versions: Set<String> = []
  for name in try FileManager.default.contentsOfDirectory(atPath: directory.path) where !name.hasPrefix(".") {
    let manifest = directory.appendingPathComponent(name).appendingPathComponent("manifest.json")
    guard FileManager.default.fileExists(atPath: manifest.path) else { continue }
    let data = try Data(contentsOf: manifest)
    let object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    versions.insert(try #require(object["version"] as? String))
  }
  return versions
}

func requireAccount(_ raw: String) throws -> AccountID {
  try #require(AccountID(raw))
}

func requireProfile(_ raw: String) throws -> ProfileID {
  try #require(ProfileID(raw))
}
