import Foundation
import Testing
@testable import OPDKit

@Test func distinctAssetRowsShareABytePath() throws {
  let data = Data(#"{"files":[{"path":"a","bytes":1},{"path":"b","bytes":2}]}"#.utf8)
  let scan = try JSONScan.scan(data)
  #expect(!scan.duplicateFields)
  #expect(scan.duplicateKeys)
  #expect(scan.counts.map(\.bytes) == [1, 2])
  #expect(scan.seen.count == 1)
}

@Test func duplicateFieldInOneAssetRowIsRejected() throws {
  let data = Data(#"{"files":[{"path":"a","bytes":1},{"path":"b","p\u0061th":"b","bytes":2}]}"#.utf8)
  let scan = try JSONScan.scan(data)
  #expect(scan.duplicateFields)
  #expect(scan.duplicateKeys)
}

@Test func duplicatePlanFieldsRemainRejected() throws {
  let scan = try JSONScan.scan(Data(#"{"path":"a","path":"a"}"#.utf8))
  #expect(scan.duplicateFields)
  #expect(scan.duplicateKeys)
}
