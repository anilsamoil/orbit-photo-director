import Foundation
@testable import OPDKit
import Testing

@Test("SHA-256 matches the empty, abc, and two-block vectors")
func sha256MatchesKnownVectors() {
  #expect(SHA256.hex(of: Data()) == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  #expect(SHA256.hex(of: Data("abc".utf8)) == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  let longer = Data("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq".utf8)
  #expect(SHA256.hex(of: longer) == "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1")
  #expect(SHA256.hex(of: knownTrack) == knownTrackSHA)
}

@Test("a manifest missing freshness.ok or a safe artifact path does not parse")
func manifestRejectsAMissingFieldAndATraversalPath() throws {
  let fixture = try publishedPlan(version: "20261203T120000Z", profile: profileBody(["reef"]))
  let object = try #require(try JSONSerialization.jsonObject(with: fixture.manifest) as? [String: Any])
  var freshness = try #require(object["freshness"] as? [String: Any])
  freshness.removeValue(forKey: "ok")
  var missing = object
  missing["freshness"] = freshness
  let missingBytes = try JSONSerialization.data(withJSONObject: missing)
  #expect(throws: PlanRejection.self) {
    try PlanManifestParser.parse(missingBytes)
  }
  do {
    _ = try PlanManifestParser.parse(missingBytes)
  } catch let rejection as PlanRejection {
    #expect(rejection.reason == "missing-field:freshness.ok")
    #expect(rejection.updateNeeded)
  }

  var artifacts = try #require(object["artifacts"] as? [String: Any])
  artifacts["passes"] = [
    "bytes": 2,
    "path": "v/20261203T120000Z/../../outbox/pwned.json",
    "sha256": knownTrackSHA,
  ]
  var escaped = object
  escaped["artifacts"] = artifacts
  do {
    _ = try PlanManifestParser.parse(try JSONSerialization.data(withJSONObject: escaped))
  } catch let rejection as PlanRejection {
    #expect(rejection.reason == "bad-artifact-path:passes")
  }
}

@Test("profile state keeps a producer target and rejects an id-only target")
func profileDocumentRejectsAPartialBody() throws {
  let alpha = try requireProfile("alpha")
  let parsed = try ProfileDocumentParser.parse(profileBody(["reef"]), profile: alpha)
  #expect(parsed.targetCount == 1)
  #expect(parsed.removedCuratedIDs == [])
  #expect(parsed.removedCuratedUpdatedAt == "2026-12-03T00:00:00.123Z")
  #expect(throws: PlanRejection.self) {
    try ProfileDocumentParser.parse(Data(#"{"targets":[]}"#.utf8), profile: alpha)
  }
  #expect(throws: PlanRejection.self) {
    try ProfileDocumentParser.parse(Data("not-json".utf8), profile: alpha)
  }
  #expect(throws: PlanRejection.self) {
    try ProfileDocumentParser.parse(
      Data(#"{"targets":[{}],"removedCuratedIds":null,"removedCuratedUpdatedAt":null}"#.utf8),
      profile: alpha
    )
  }
  #expect(throws: PlanRejection.self) {
    try ProfileDocumentParser.parse(
      Data(
        #"{"targets":[{"id":"personal:alpha:reef"}],"removedCuratedIds":[],"removedCuratedUpdatedAt":"2026-12-03T00:00:00.123Z"}"#.utf8
      ),
      profile: alpha
    )
  }
  #expect(throws: PlanRejection.self) {
    try ProfileDocumentParser.parse(
      Data(#"{"targets":[{"id":"reef"}],"removedCuratedIds":[],"removedCuratedUpdatedAt":"soon"}"#.utf8),
      profile: alpha
    )
  }
  #expect(PlanVersion("20261203T120000Z") != nil)
  #expect(PlanVersion("20240229T000000Z") != nil)
  #expect(PlanVersion("20230229T000000Z") == nil)
  #expect(PlanVersion("20261303T120000Z") == nil)
  #expect(PlanVersion("20261203T250000Z") == nil)
  #expect(PlanVersion("٢٠٢٦١٢٠٣T120000Z") == nil)
}
