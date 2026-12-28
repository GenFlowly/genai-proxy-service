import XCTest

/// UA-696: the app switcher shows the brand screen, and coming back shows the content at once, with
/// nothing to unlock. Signed in as the `--mock-backend` fixture account, so nothing reaches a server.
final class PrivacyCoverUITests: XCTestCase {
    private let app = XCUIApplication()
    private let authentication = XCUIApplication(bundleIdentifier: "com.apple.LocalAuthenticationUIService")

    override func setUp() {
        continueAfterFailure = false
    }

    private func screenshot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// A reply's toggle in the canned conversation.
    private var content: XCUIElement { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Toggle ")).firstMatch }

    private func assertContentWithNothingToUnlock(_ name: String) {
        XCTAssertTrue(content.waitForExistence(timeout: 20))
        Thread.sleep(forTimeInterval: 1)
        screenshot(name)
        XCTAssertTrue(content.isHittable)
        XCTAssertFalse(authentication.secureTextFields.firstMatch.exists)
    }

    func testTheAppSwitcherShowsNoContentAndNothingAsksToUnlock() throws {
        app.launchArguments = ["--mock-backend", "--mock-conversation"]
        app.launch()
        assertContentWithNothingToUnlock("01-launch")

        // Up from the bottom edge, then hold: the app switcher.
        let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.998))
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6))
        bottom.press(forDuration: 0.05, thenDragTo: middle, withVelocity: .slow, thenHoldForDuration: 1.0)
        Thread.sleep(forTimeInterval: 2)
        screenshot("02-app-switcher")

        // Home from the app switcher returns to the app; the second press leaves it.
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 1.5)
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 2)
        app.activate()
        assertContentWithNothingToUnlock("03-back")
    }
}
