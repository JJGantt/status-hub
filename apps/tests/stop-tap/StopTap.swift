// Taps the stop button on a page while a reply is read aloud (Watch/StopPlayback.swift), in the simulator.
// Run: apps/tests/run-stop-tap.sh
import XCTest
final class StopTap: XCTestCase {
    @MainActor func press(_ page: String) {
        let app = XCUIApplication(bundleIdentifier: "com.jaredgantt.statushub.watch")
        app.launchArguments = ["-page", page, "-say", "60"]
        app.launchEnvironment = ["HUB_TOKEN": ProcessInfo.processInfo.environment["HUB_TOKEN"] ?? ""]
        app.launch()
        let stop = app.buttons["Stop"].firstMatch
        let shown = stop.waitForExistence(timeout: 15)
        if !shown { print(app.debugDescription) }
        XCTAssert(shown, "\(page): stop shown")
        guard shown else { return }
        stop.tap()
        XCTAssert(stop.waitForNonExistence(timeout: 2), "\(page): gone after the tap")
        app.terminate()
    }
    @MainActor func testSessions() { press("sessions") }
    @MainActor func testHome() { press("home") }
    @MainActor func testDay() { press("day") }
}
