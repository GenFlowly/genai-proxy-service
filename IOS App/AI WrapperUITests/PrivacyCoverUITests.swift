import XCTest

/// UA-696: what the app switcher shows of the app, and the lock at launch and on coming back.
/// Signed in as the `--mock-backend` fixture account, so nothing reaches a server. The simulator
/// asks for its passcode, which takes any digits.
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
    private var passcode: XCUIElement { authentication.secureTextFields.firstMatch }
    private var unlock: XCUIElement { app.buttons["app-lock-unlock"] }

    private func enterPasscode() {
        XCTAssertTrue(passcode.waitForExistence(timeout: 10))
        passcode.typeText("1234\n")
    }

    func testTheAppSwitcherAndTheLockShowNoContent() throws {
        app.launchArguments = ["--mock-backend", "--mock-conversation", "-appLockTimeoutSeconds", "0"]
        app.launch()

        // Signed in: the launch asks for the device owner before any content shows.
        XCTAssertTrue(passcode.waitForExistence(timeout: 20))
        XCTAssertFalse(content.exists && content.isHittable)
        screenshot("01-launch-asks-for-the-passcode")
        enterPasscode()
        XCTAssertTrue(content.waitForExistence(timeout: 10))
        XCTAssertFalse(unlock.exists)
        Thread.sleep(forTimeInterval: 1)
        screenshot("02-content")

        // Up from the bottom edge, then hold: the app switcher.
        let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.998))
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6))
        bottom.press(forDuration: 0.05, thenDragTo: middle, withVelocity: .slow, thenHoldForDuration: 1.0)
        Thread.sleep(forTimeInterval: 2)
        screenshot("03-app-switcher")

        // Home from the app switcher returns to the app; the second press leaves it. Back with a
        // timeout of 0: it asks again.
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 1.5)
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 2)
        app.activate()
        XCTAssertTrue(passcode.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 1)
        screenshot("04-return-asks-for-the-passcode")

        // Leaving cancels the prompt: the lock stays, with Unlock and Logout.
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 2)
        app.activate()
        XCTAssertTrue(unlock.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["app-lock-logout"].exists)
        XCTAssertFalse(content.exists && content.isHittable)
        Thread.sleep(forTimeInterval: 1)
        screenshot("05-locked")

        unlock.tap()
        enterPasscode()
        XCTAssertTrue(unlock.waitForNonExistence(timeout: 10))
        XCTAssertTrue(content.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 1)
        screenshot("06-unlocked")
    }
}
