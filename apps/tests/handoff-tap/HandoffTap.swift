// Aims and clicks on the handoff screen (Watch/HandoffView.swift), in the simulator against server.py.
// Run: apps/tests/run-handoff-tap.sh
import XCTest

final class HandoffTap: XCTestCase {
    let hub = ProcessInfo.processInfo.environment["HUB_HOST"] ?? ""

    @discardableResult func get(_ path: String) -> Data {
        let done = expectation(description: path)
        nonisolated(unsafe) var out = Data()
        URLSession.shared.dataTask(with: URL(string: hub + path)!) { d, _, _ in out = d ?? Data(); done.fulfill() }.resume()
        wait(for: [done], timeout: 10)
        return out
    }
    func did() -> [[String: Any]] { (try? JSONSerialization.jsonObject(with: get("/did"))) as? [[String: Any]] ?? [] }
    /// What was sent, once it has arrived.
    func sent(_ n: Int) -> [[String: Any]] {
        for _ in 0..<20 { let d = did(); if d.count >= n { return d }; usleep(100_000) }
        return did()
    }
    @MainActor func picture(_ name: String) {
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        a.name = name; a.lifetime = .keepAlways; add(a)
    }
    @MainActor func open() -> XCUIApplication {
        get("/reset")
        let app = XCUIApplication(bundleIdentifier: "com.jaredgantt.statushub.watch")
        app.launchArguments = ["-handoff", "t"]
        app.launchEnvironment = ["HUB_TOKEN": "test", "HUB_HOST": hub]
        app.launch()
        addTeardownBlock { @MainActor in app.terminate() }
        XCTAssert(app.buttons["More"].waitForExistence(timeout: 20))
        sleep(3)
        return app
    }
    @MainActor func at(_ app: XCUIApplication, _ x: Double, _ y: Double) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
    }

    @MainActor func testTouchingAimsAndOnlyClickClicks() {
        let app = open()
        let target = app.descendants(matching: .any)["target"], click = app.buttons["Click"]
        picture("1-opened")
        XCTAssertFalse(click.exists, "nothing to click before he aims")
        at(app, 0.3, 0.45).tap()
        XCTAssert(click.waitForExistence(timeout: 2), "a tap places the target")
        let first = target.frame
        at(app, 0.6, 0.55).tap()
        XCTAssert(target.frame.midX > first.midX + 20, "another tap moves it")
        let second = target.frame
        // From a corner away from the target: it moves by the finger's distance, not to the finger.
        at(app, 0.2, 0.35).press(forDuration: 0.05, thenDragTo: at(app, 0.1, 0.35))
        let third = target.frame
        XCTAssert(third.midX < second.midX - 5 && third.midX > second.midX - 40, "a drag moves it from where it is: \(second) -> \(third)")
        XCTAssertEqual(did().count, 0, "and nothing has been clicked")
        picture("2-aimed")

        click.tap()
        let tap = sent(1)
        XCTAssertEqual(tap.count, 1)
        XCTAssertEqual(tap.first?["kind"] as? String, "tap")
        let w = app.frame.width, h = w * 910 / 1400, top = (app.frame.height - h) / 2
        XCTAssertEqual(tap.first?["x"] as? Double ?? -1, third.midX / w, accuracy: 0.02, "the click is at the target")
        XCTAssertEqual(tap.first?["y"] as? Double ?? -1, (third.midY - top) / h, accuracy: 0.03)
        XCTAssertFalse(click.isEnabled, "no second click while the first is out, with nothing having answered it")
        picture("3-clicked")
        get("/next")
        XCTAssert(click.waitForNonExistence(timeout: 5), "the click was made: its target goes")
    }

    @MainActor func testTheCrownZoomsInOnTheTarget() {
        let app = open()
        at(app, 0.4, 0.45).tap()
        let target = app.descendants(matching: .any)["target"]
        XCTAssert(target.waitForExistence(timeout: 2))
        let before = target.frame
        XCUIDevice.shared.rotateDigitalCrown(delta: 0.5)
        sleep(1)
        XCTAssertEqual(target.frame.midX, before.midX, accuracy: 2, "it stays in its place as the picture grows")
        picture("5-zoomed")
        at(app, 0.2, 0.35).press(forDuration: 0.05, thenDragTo: at(app, 0.45, 0.35))
        let moved = target.frame.midX - before.midX
        XCTAssert(moved > 5, "and still moves")
        app.buttons["Click"].tap()
        let w = app.frame.width
        let x = sent(1).first?["x"] as? Double ?? -1
        XCTAssert(x > before.midX / w + 0.005 && x < before.midX / w + 0.2, "a drag is a finer move zoomed in: \(x)")
    }

    @MainActor func testARefusedClickKeepsItsTarget() {
        let app = open()
        let click = app.buttons["Click"]
        at(app, 0.5, 0.5).tap()
        XCTAssert(click.waitForExistence(timeout: 2))
        click.tap()
        XCTAssertEqual(sent(1).count, 1)
        get("/next?made=0")
        sleep(3)
        XCTAssert(click.exists && click.isEnabled, "still aimed, on the new picture")
        click.tap()
        let both = sent(2)
        XCTAssertEqual(both.count, 2)
        XCTAssertEqual((both.last?["seq"] as? Int ?? 0) - (both.first?["seq"] as? Int ?? 0), 1, "the second is made on the picture he was then shown")
    }

    @MainActor func testTheRestIsBehindOneButton() {
        let app = open()
        app.buttons["More"].tap()
        XCTAssert(app.buttons["Enter"].waitForExistence(timeout: 3))
        picture("4-more")
        app.buttons["Enter"].tap()
        let d = sent(1)
        XCTAssertEqual(d.first?["kind"] as? String, "key")
        XCTAssertEqual(d.first?["key"] as? String, "enter")
    }
}
