import XCTest

/// UA-661: signed in, the app opens on a new chat; signed out, on the L1 Menu. A real launch, as the
/// `--mock-backend` fixture account, so nothing reaches a server.
final class LaunchUITests: XCTestCase {
    private let app = XCUIApplication()
    private var menuItem: XCUIElement { app.buttons["l1-menu-item-chat"] }
    private var composer: XCUIElement { app.textViews.firstMatch }

    override func setUp() {
        continueAfterFailure = false
    }

    private func launch(_ arguments: String...) {
        app.launchArguments = ["--mock-backend"] + arguments
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 20))
    }

    private func assertOnANewChat(_ name: String, file: StaticString = #filePath, line: UInt = #line) {
        let shown = composer.waitForExistence(timeout: 20)
        Thread.sleep(forTimeInterval: 1)
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTAssertFalse(menuItem.exists && menuItem.isHittable, "the app opened on the menu", file: file, line: line)
        XCTAssertTrue(shown && composer.isHittable, "no new chat to type in", file: file, line: line)
    }

    func testSignedInItOpensOnANewChat() {
        launch()
        assertOnANewChat("signed-in")
    }

    /// The session is in the Keychain; the account id is only in the cache, which iOS can keep shut.
    func testSignedInItOpensOnANewChatWhenTheCacheCannotSayWhichAccount() {
        launch("--mock-unknown-account")
        assertOnANewChat("signed-in-cache-shut")
    }

    /// Started before the first unlock after a restart, when nobody can say whether somebody is signed in (UA-887).
    func testItOpensOnANewChatOnceTheSessionCanBeRead() {
        launch("--mock-locked-keychain")
        expectation(for: NSPredicate(format: "hittable == true"), evaluatedWith: composer)
        waitForExpectations(timeout: 20)
        assertOnANewChat("signed-in-keychain-opened")
    }

    func testEveryLaunchOpensOnANewChat() {
        launch()
        assertOnANewChat("first-launch")
        app.terminate()
        launch()
        assertOnANewChat("second-launch")
    }

    func testSignedOutItOpensOnTheMenu() {
        launch("--logout")
        XCTAssertTrue(app.buttons["l1-menu-login"].waitForExistence(timeout: 20))
    }
}
