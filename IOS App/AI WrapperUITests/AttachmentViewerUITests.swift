import XCTest

/// UA-712: an attachment opens in the app's own preview, never in Safari. The canned conversation's
/// report.pdf comes from `--mock-backend`, so nothing reaches a server.
final class AttachmentViewerUITests: XCTestCase {
    private let app = XCUIApplication()
    private let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")

    override func setUp() {
        continueAfterFailure = false
    }

    private func screenshot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testAnAttachmentOpensInTheApp() throws {
        app.launchArguments = ["--mock-backend", "--mock-conversation", "--ui-testing"]
        app.launch()
        let card = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "report.pdf")).firstMatch
        for _ in 0..<12 where !(card.exists && card.isHittable) { app.swipeUp() }
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        screenshot("07-attachment-card")
        card.tap()

        // Quick Look's own controls, inside this app.
        let preview = app.otherElements["QLPreviewControllerView"].firstMatch
        let shown = preview.waitForExistence(timeout: 20) || app.navigationBars.firstMatch.waitForExistence(timeout: 5)
        XCTAssertTrue(shown)
        Thread.sleep(forTimeInterval: 6)
        XCTAssertEqual(app.state, .runningForeground)
        XCTAssertNotEqual(safari.state, .runningForeground)
        screenshot("08-attachment-in-app-preview")

        // Closing it deletes the file (checked from the simulator's side: tmp/Attachments is empty).
        let close = app.buttons.matching(NSPredicate(format: "label IN %@ OR identifier IN %@", ["Close", "Done"], ["QLOverlayDoneButtonAccessibilityIdentifier"])).firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        close.tap()
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 2)
    }
}
