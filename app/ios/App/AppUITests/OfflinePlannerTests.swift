#if SNAP_OFFLINE && !HOST_PROOF
import XCTest

final class OfflinePlannerTests: XCTestCase {
    @MainActor
    func testPublicPlanAfterColdLaunch() {
        continueAfterFailure = false
        let app = XCUIApplication()
        for launch in 1...2 {
            app.launch()
            XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
            let page = app.webViews.firstMatch
            XCTAssertTrue(page.waitForExistence(timeout: 30))
            func text(_ value: String) -> XCUIElement {
                page.descendants(matching: .any)
                    .matching(NSPredicate(format: "label CONTAINS[c] %@", value)).firstMatch
            }
            XCTAssertTrue(text("Signed out").waitForExistence(timeout: 30))
            XCTAssertTrue(text("Next 90 minutes").waitForExistence(timeout: 30))
            page.buttons["UPCOMING"].tap()
            XCTAssertTrue(text("Later passes").waitForExistence(timeout: 30))
            XCTAssertTrue(text("geometry only").waitForExistence(timeout: 30))
            XCTAssertTrue(text("off nadir").waitForExistence(timeout: 30))
            let frame = XCTAttachment(screenshot: app.screenshot())
            frame.name = "SNAP-offline-\(launch)"
            frame.lifetime = .keepAlways
            add(frame)
            page.buttons["QUEUE"].tap()
            XCTAssertTrue(text("Next 90 minutes").waitForExistence(timeout: 30))
            page.buttons["Settings"].tap()
            let policy = page.links["Privacy Policy"]
            XCTAssertTrue(policy.wait(for: \.isHittable, toEqual: true, timeout: 30))
            XCTAssertEqual(app.state, .runningForeground)
            app.terminate()
        }
    }
}
#endif
