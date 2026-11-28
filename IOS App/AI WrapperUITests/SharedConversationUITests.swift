import XCTest

/// The phone chat screen on the canned conversation, opened as your own or as one shared with
/// you view only (`--mock-shared-view`): what stays clear of the header, and what a viewer can do.
final class SharedConversationUITests: XCTestCase {

    override func setUpWithError() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
    }

    @MainActor
    private func launch(_ arguments: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = arguments + ["--ui-testing"]
        app.launch()
        return app
    }

    private func element(_ query: XCUIElementQuery, labelled text: String) -> XCUIElement {
        query.matching(NSPredicate(format: "label == %@", text)).firstMatch
    }

    private func vendorToggles(_ app: XCUIApplication) -> XCUIElementQuery {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Toggle "))
    }

    private func attach(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    /// Lets the landing scroll (0.1s after the response appears) finish.
    private func settle() { Thread.sleep(forTimeInterval: 1.5) }

    /// Opening a conversation lands its answer below the header: the vendor buttons above the
    /// answer can be seen and tapped, rather than smearing through the header's blur.
    @MainActor
    func testOpeningAConversationLandsTheVendorButtonsBelowTheHeader() throws {
        let app = launch(["--mock-conversation"])
        let pill = app.buttons["mobile-header-pill"]
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        let toggle = vendorToggles(app).firstMatch
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        settle()
        attach(app, "opened")
        XCTAssertGreaterThanOrEqual(toggle.frame.minY, pill.frame.maxY)
        XCTAssertTrue(toggle.isHittable)
    }

    /// The same for a conversation shared with you, whose answer also starts below the pill
    /// naming who shared it.
    @MainActor
    func testOpeningASharedConversationLandsTheAnswerBelowTheSharedByPill() throws {
        let app = launch(["--mock-conversation", "--mock-shared-view"])
        let sharedBy = app.staticTexts["shared-by"]
        XCTAssertTrue(sharedBy.waitForExistence(timeout: 10))
        let toggle = vendorToggles(app).firstMatch
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        settle()
        attach(app, "shared-opened")
        XCTAssertGreaterThanOrEqual(toggle.frame.minY, sharedBy.frame.maxY)
    }

    /// Scrolled to the top, a shared conversation's first author line starts below the pill.
    @MainActor
    func testTheSharedByPillLeavesTheFirstAuthorLineClear() throws {
        let app = launch(["--mock-conversation", "--mock-shared-view"])
        let sharedBy = app.staticTexts["shared-by"]
        XCTAssertTrue(sharedBy.waitForExistence(timeout: 10))
        settle()
        for _ in 0..<3 { app.swipeDown(velocity: .fast) }
        settle()
        let copyPrompt = element(app.buttons, labelled: "Copy Prompt")
        XCTAssertTrue(copyPrompt.exists)
        attach(app, "shared-top")
        XCTAssertGreaterThanOrEqual(copyPrompt.frame.minY, sharedBy.frame.maxY)
    }

    /// Picking a turn in the Outline lands the turn's first line below the header.
    @MainActor
    func testPickingATurnInTheOutlineLandsItBelowTheHeader() throws {
        let app = launch(["--mock-two-turns"])
        let pill = app.buttons["mobile-header-pill"]
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        settle()
        pill.tap()
        let rows = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "outline-row-"))
        XCTAssertTrue(rows.firstMatch.waitForExistence(timeout: 5))
        rows.element(boundBy: 0).tap()
        XCTAssertTrue(app.buttons["outline-sheet-close"].waitForNonExistence(timeout: 5))
        settle()
        attach(app, "outline-jump")
        let prompt = app.buttons.matching(NSPredicate(format: "label == %@", "Copy Prompt")).element(boundBy: 0)
        XCTAssertGreaterThanOrEqual(prompt.frame.minY, pill.frame.maxY)
    }

    /// A view-only viewer can fork the answer into their own conversation, but has nothing to
    /// regenerate or follow up in: the conversation isn't theirs to post into.
    @MainActor
    func testAViewOnlyConversationOffersForkButNotRegenerateOrFollowUp() throws {
        let app = launch(["--mock-conversation", "--mock-shared-view"])
        let fork = element(app.buttons, labelled: "Fork")
        XCTAssertTrue(fork.waitForExistence(timeout: 10))
        for _ in 0..<12 where !fork.isHittable { app.swipeUp() }
        settle()
        attach(app, "view-only-actions")
        XCTAssertFalse(element(app.buttons, labelled: "Regenerate").exists)
        XCTAssertFalse(element(app.buttons, labelled: "Follow up").exists)
    }

    /// Your own conversation keeps Regenerate and Follow up.
    @MainActor
    func testAnOwnedConversationStillOffersRegenerateAndFollowUp() throws {
        let app = launch(["--mock-conversation"])
        XCTAssertTrue(element(app.buttons, labelled: "Fork").waitForExistence(timeout: 10))
        XCTAssertTrue(element(app.buttons, labelled: "Regenerate").exists)
        XCTAssertTrue(element(app.buttons, labelled: "Follow up").exists)
    }

    /// Typing a note in the Report sheet keeps Send report above the keyboard.
    @MainActor
    func testTheReportSheetKeepsSendReportAboveTheKeyboard() throws {
        let app = launch(["--mock-conversation", "--mock-shared-view"])
        XCTAssertTrue(app.staticTexts["shared-by"].waitForExistence(timeout: 10))
        element(app.buttons, labelled: "More actions").tap()
        let report = element(app.buttons, labelled: "Report conversation")
        XCTAssertTrue(report.waitForExistence(timeout: 5))
        report.tap()
        XCTAssertTrue(app.buttons["report-reason-SPAM"].waitForExistence(timeout: 5))
        app.buttons["report-reason-SPAM"].tap()
        app.textViews["report-details"].tap()
        app.typeText("It repeats the same link")

        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        let send = app.buttons["report-send"]
        let deadline = Date().addingTimeInterval(3)
        while send.frame.maxY > keyboard.frame.minY, Date() < deadline {
            Thread.sleep(forTimeInterval: 0.1)
        }
        attach(app, "report-typing")
        XCTAssertLessThanOrEqual(send.frame.maxY, keyboard.frame.minY)
        XCTAssertTrue(send.isHittable)
    }
}
