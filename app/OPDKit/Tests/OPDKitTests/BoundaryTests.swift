import Foundation
@testable import OPDKit
import Testing

@Test("OPDKit imports no UIKit and no WebKit, and tests import Testing, not XCTest")
func kitImportsStayInsideThePackageRules() throws {
  let packageRoot = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .deletingLastPathComponent()
  let sources = packageRoot.appendingPathComponent("Sources/OPDKit")
  let tests = packageRoot.appendingPathComponent("Tests")
  let sourceFiles = try swiftFiles(sources)
  let testFiles = try swiftFiles(tests)
  #expect(!sourceFiles.isEmpty)
  for url in sourceFiles {
    let text = try String(contentsOf: url, encoding: .utf8)
    #expect(!imports(text, "UIKit"), "\(url.lastPathComponent) imports UIKit. OPDKit imports no UIKit and no WebKit.")
    #expect(!imports(text, "WebKit"), "\(url.lastPathComponent) imports WebKit. OPDKit imports no UIKit and no WebKit.")
    if url.lastPathComponent != "Clock.swift" {
      #expect(!text.contains("Date()"), "\(url.lastPathComponent) reads the clock directly")
    }
  }
  for url in testFiles {
    let text = try String(contentsOf: url, encoding: .utf8)
    #expect(!imports(text, "XCTest"), "\(url.lastPathComponent) imports XCTest. OPDKit tests import Testing, not XCTest.")
  }
}

private func imports(_ text: String, _ module: String) -> Bool {
  text.split(separator: "\n").contains { line in
    line.trimmingCharacters(in: .whitespaces).hasPrefix("import \(module)")
  }
}

private func swiftFiles(_ directory: URL) throws -> [URL] {
  guard let enumerator = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil) else { return [] }
  var files: [URL] = []
  for case let url as URL in enumerator where url.pathExtension == "swift" {
    files.append(url)
  }
  return files
}
