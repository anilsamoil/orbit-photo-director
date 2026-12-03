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

func profileBody(_ ids: [String]) -> Data {
  let targets = ids.map { #"{"id":"\#($0)"}"# }.joined(separator: ",")
  return Data(
    #"{"removedCuratedIds":[],"removedCuratedUpdatedAt":"2026-12-03T00:00:00Z","targets":[\#(targets)]}"#.utf8
  )
}

final class FixtureTransport: PlanTransport, @unchecked Sendable {
  private var manifestBody: Data
  private var artifactBodies: [String: Data]
  private var profileResult: Result<Data, PlanTransportError>
  private var manifestCount = 0
  private var artifactCount = 0
  private var profileCount = 0
  private var manifestError: PlanTransportError?
  var beforeArtifact: (@Sendable () async -> Void)?

  init(manifest: Data = Data(), artifacts: [String: Data] = [:], profile: Result<Data, PlanTransportError> = .success(Data())) {
    manifestBody = manifest
    artifactBodies = artifacts
    profileResult = profile
  }

  func load(_ fixture: PublishedFixture, profile: Data? = nil) {
    manifestBody = fixture.manifest
    artifactBodies = fixture.artifacts
    profileResult = .success(profile ?? fixture.profile)
    manifestError = nil
  }

  func failManifest(_ error: PlanTransportError) {
    manifestBody = Data()
    manifestError = error
  }

  func manifest(for account: AccountID) async throws -> Data {
    _ = account
    manifestCount += 1
    if let manifestError { throw manifestError }
    return manifestBody
  }

  func artifact(for account: AccountID, path: String) async throws -> Data {
    _ = account
    let hook = beforeArtifact
    beforeArtifact = nil
    await hook?()
    artifactCount += 1
    guard let body = artifactBodies[path] else { throw PlanTransportError.unavailable }
    return body
  }

  func profileState(for account: AccountID, profile: ProfileID) async throws -> Data {
    _ = (account, profile)
    profileCount += 1
    return try profileResult.get()
  }

  func setProfile(_ result: Result<Data, PlanTransportError>) {
    profileResult = result
  }

  var counts: (manifest: Int, artifact: Int, profile: Int) {
    (manifestCount, artifactCount, profileCount)
  }
}

struct OpenedStore {
  var url: URL
  var root: DirectoryFileRoot
  var clock: ManualClock
  var store: PlanStore

  static func make(protected: Bool = true) throws -> OpenedStore {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("opd-\(UUID().uuidString)")
    let root = try DirectoryFileRoot(root: url, protectedStorageAvailable: protected)
    let clock = ManualClock(epoch)
    return OpenedStore(url: url, root: root, clock: clock, store: PlanStore(root: root, clock: clock))
  }

  func close() {
    try? FileManager.default.removeItem(at: url)
  }
}

func generationVersions(url: URL, account: AccountID) throws -> Set<String> {
  let directory = url.appendingPathComponent("accounts/\(account.rawValue)/generations")
  guard FileManager.default.fileExists(atPath: directory.path) else { return [] }
  var versions: Set<String> = []
  for name in try FileManager.default.contentsOfDirectory(atPath: directory.path) where !name.hasPrefix(".") {
    let manifest = directory.appendingPathComponent(name).appendingPathComponent("manifest.json")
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
