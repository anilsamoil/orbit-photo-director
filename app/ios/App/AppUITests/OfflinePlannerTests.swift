#if SNAP_OFFLINE && !HOST_PROOF
import UIKit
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

#if SNAP_OFFLINE && !HOST_PROOF && SNAP_MAP_TESTS
final class OfflineAtlasProbe: XCTestCase {
    @MainActor
    func testEarthFromStation() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        let page = app.webViews.firstMatch
        XCTAssertTrue(page.waitForExistence(timeout: 30))
        func text(_ value: String) -> XCUIElement {
            page.descendants(matching: .any)
                .matching(NSPredicate(format: "label CONTAINS[c] %@", value)).firstMatch
        }
        func tap(_ name: String) {
            let button = page.buttons[name]
            XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 30), name)
            XCTAssertTrue(button.wait(for: \.isEnabled, toEqual: true, timeout: 30), name)
            button.tap()
        }
        func checkEarth(_ angle: Int, _ name: String) {
            XCTAssertTrue(text("\(angle)° FOV").waitForExistence(timeout: 30))
            XCTAssertTrue(text("Loading Earth").waitForNonExistence(timeout: 30))
            XCTAssertFalse(text("Earth unavailable").exists)
            XCTAssertTrue(text("NASA").waitForExistence(timeout: 30))
            XCTAssertTrue(text("Orbit epoch").waitForExistence(timeout: 30))
            let frame = XCTAttachment(screenshot: app.screenshot())
            frame.name = "SNAP-earth-" + name
            frame.lifetime = .keepAlways
            add(frame)
        }
        XCTAssertTrue(text("Signed out").waitForExistence(timeout: 30))
        tap("ISS")
        checkEarth(81, "wide")
        let tablet = UIDevice.current.userInterfaceIdiom == .pad
        if tablet {
            func checkPlan(_ level: String) {
                XCTAssertTrue(text(level).waitForExistence(timeout: 30), level)
                XCTAssertTrue(text("Loading Plan").waitForNonExistence(timeout: 30))
                XCTAssertFalse(text("Plan unavailable").exists)
                XCTAssertTrue(text("UTC").exists)
                XCTAssertTrue(page.buttons["Zoom in Plan"].exists)
            }
            checkPlan("Zoom 4")
            checkEarth(81, "plan")
            for level in ["Zoom 5", "Zoom 6 · enlarged", "Zoom 7 · enlarged"] {
                tap("Zoom in Plan")
                checkPlan(level)
            }
            XCTAssertFalse(page.buttons["Zoom in Plan"].isEnabled)
            checkEarth(81, "detail")
            tap("Zoom out Plan")
            checkPlan("Zoom 6 · enlarged")
        } else {
            XCTAssertFalse(page.buttons["Zoom in Plan"].exists)
        }
        tap("Narrow ISS view")
        checkEarth(40, "medium")
        tap("Narrow ISS view")
        checkEarth(18, "close")
        XCTAssertFalse(page.buttons["Narrow ISS view"].isEnabled)
        tap("Widen ISS view")
        checkEarth(40, "wider")
        tap("MAP")
        XCTAssertTrue(text("Natural Earth").waitForExistence(timeout: 30))
        XCTAssertTrue(text("Loading offline map").waitForNonExistence(timeout: 30))
        XCTAssertFalse(text("Some map data is unavailable").exists)
        tap("ISS")
        checkEarth(81, "reopened")
        if tablet {
            XCTAssertTrue(text("Zoom 4").waitForExistence(timeout: 30))
            XCTAssertFalse(text("Plan unavailable").exists)
        }
        tap("QUEUE")
        XCTAssertTrue(text("Next 90 minutes").waitForExistence(timeout: 30))
        XCTAssertEqual(app.state, .runningForeground)
    }

    @MainActor
    func testLocalAtlas() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        let page = app.webViews.firstMatch
        XCTAssertTrue(page.waitForExistence(timeout: 30))
        func marker(_ phrase: String) -> XCUIElement {
            page.descendants(matching: .any)
                .matching(NSPredicate(format: "label CONTAINS[c] %@", phrase)).firstMatch
        }
        func hit(_ label: String) {
            let button = ["Day", "Night", "Labels"].contains(label) ? page.switches[label] : page.buttons[label]
            XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 30), label)
            XCTAssertTrue(button.wait(for: \.isEnabled, toEqual: true, timeout: 30), label)
            button.tap()
        }
        func frame(_ name: String) {
            let image = XCTAttachment(screenshot: app.screenshot())
            image.name = "SNAP-map-" + name
            image.lifetime = .keepAlways
            add(image)
        }
        XCTAssertTrue(marker("Next 90 minutes").waitForExistence(timeout: 30))
        hit("MAP")
        let labels = page.switches["Labels"]
        XCTAssertTrue(labels.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        XCTAssertEqual(labels.value as? String, "1")
        XCTAssertTrue(marker("Loading offline map").waitForNonExistence(timeout: 30))
        XCTAssertFalse(marker("Some map data is unavailable").exists)
        XCTAssertTrue(marker("Natural Earth").waitForExistence(timeout: 30))
        XCTAssertTrue(marker("NASA").waitForExistence(timeout: 30))
        frame("day")
        XCTAssertEqual(page.switches["Day"].value as? String, "1")
        hit("Night")
        XCTAssertEqual(page.switches["Night"].value as? String, "1")
        XCTAssertEqual(page.switches["Day"].value as? String, "0")
        XCTAssertFalse(marker("Some map data is unavailable").exists)
        frame("night")
        hit("Labels")
        XCTAssertEqual(labels.value as? String, "0")
        hit("Zoom in")
        hit("Zoom in")
        frame("zoom")
        hit("Day")
        XCTAssertEqual(page.switches["Day"].value as? String, "1")
        XCTAssertEqual(page.switches["Night"].value as? String, "0")
        hit("Labels")
        XCTAssertEqual(labels.value as? String, "1")
        hit("QUEUE")
        XCTAssertTrue(marker("Next 90 minutes").waitForExistence(timeout: 30))
        hit("MAP")
        XCTAssertTrue(marker("Natural Earth").waitForExistence(timeout: 30))
        XCTAssertFalse(marker("Some map data is unavailable").exists)
        XCTAssertEqual(app.state, .runningForeground)
        frame("restored")

        hit("UPCOMING")
        XCTAssertTrue(marker("Later passes").waitForExistence(timeout: 30))
        let locate = page.buttons.matching(identifier: "Show on map").firstMatch
        XCTAssertTrue(locate.wait(for: \.isHittable, toEqual: true, timeout: 30))
        locate.tap()
        XCTAssertTrue(page.buttons["Back to Upcoming"].waitForExistence(timeout: 30))
        XCTAssertTrue(marker("Natural Earth").waitForExistence(timeout: 30))
        XCTAssertFalse(marker("Some map data is unavailable").exists)
        frame("target")
        hit("Back to Upcoming")
        XCTAssertTrue(marker("Later passes").waitForExistence(timeout: 30))
        XCTAssertTrue(locate.wait(for: \.isHittable, toEqual: true, timeout: 30))
        frame("return")
    }
}
#endif
