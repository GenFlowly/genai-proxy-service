import XCTest

/// The phone's agents list on the canned `--mock-agents`: the System default, the claim
/// comparison template, a 100-step pipeline, an agent of your own and a coding agent. No
/// sign-in, no backend.
final class AgentsListUITests: XCTestCase {
    private static let systemAgent = "GRP7C7B8B103694"
    private static let hundredSteps = "GRPHUNDREDSTEPS"
    private static let codingAgent = "GRPFIXTHEBUILD"
    private static let nodeTypeCodes = [
        "GENERATION", "RESPONSE_GENERATOR", "TOOL_EXECUTOR", "MEMORY", "HUMAN_INPUT",
        "QUERY_ANALYZER", "FOR_EACH", "LOOP", "PARALLEL", "CODING_AGENT",
    ]

    override func setUpWithError() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
    }

    @MainActor
    private func launch(theme: String = "light") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--mock-agents", "--ui-testing", "-theme", theme]
        app.launch()
        return app
    }

    private func shot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// Picks Code in the menu, then the coding agent there: the page shows Code with its tile
    /// expanded.
    @MainActor
    private func openTheCodingAgent(_ app: XCUIApplication, menuShot: String? = nil) {
        app.buttons["Menu"].tap()
        let code = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Code,")).firstMatch
        XCTAssertTrue(code.waitForExistence(timeout: 5))
        XCTAssertEqual(code.label, "Code, 1")
        code.tap()
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Fix the build,")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        if let menuShot { shot(app, menuShot) }
        row.tap()
        XCTAssertTrue(app.otherElements["agent-tile-steps-\(Self.codingAgent)"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testTappingATileExpandsItAndTappingAgainCollapsesIt() throws {
        let app = launch()
        let toggle = app.buttons["agent-tile-toggle-\(Self.systemAgent)"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        let steps = app.otherElements["agent-tile-steps-\(Self.systemAgent)"]
        XCTAssertFalse(steps.exists)

        toggle.tap()
        XCTAssertTrue(steps.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["calls tools in a loop until it answers · up to 40 rounds"].exists)
        XCTAssertTrue(app.staticTexts["8 tools"].exists)
        shot(app, "expanded-light")

        toggle.tap()
        XCTAssertTrue(steps.waitForNonExistence(timeout: 5))
    }

    @MainActor
    func testTheToolsPlusNRevealsEveryToolInPlace() throws {
        let app = launch()
        let toggle = app.buttons["agent-tile-toggle-\(Self.systemAgent)"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        toggle.tap()
        let more = app.buttons["agent-tools-more-\(Self.systemAgent)"]
        XCTAssertTrue(more.waitForExistence(timeout: 5))
        XCTAssertEqual(more.label, "Show 3 more tools")
        XCTAssertFalse(app.staticTexts["Helpers"].exists)
        more.tap()
        for tool in ["Knowledge", "Web search", "PDF", "Todos", "Files ×3", "Helpers"] {
            XCTAssertTrue(app.staticTexts[tool].exists, tool)
        }
        shot(app, "tools-revealed-light")
        XCTAssertEqual(more.label, "Show less")
    }

    @MainActor
    func testTheThreeDotsOpenTheDetailsSheetAndCopyPutsTheDesktopLinkOnThePasteboard() throws {
        let app = launch()
        let toggle = app.buttons["agent-tile-toggle-\(Self.systemAgent)"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        toggle.tap()
        app.buttons["agents-details-button"].tap()

        let sheet = app.descendants(matching: .any).matching(identifier: "agent-details-sheet").firstMatch
        XCTAssertTrue(sheet.waitForExistence(timeout: 5))
        for label in ["Graph ID", "Created", "Last updated", "Last used", "Times used", "Steps", "Max rounds", "Helpers"] {
            XCTAssertTrue(sheet.staticTexts[label].exists, label)
        }
        XCTAssertTrue(sheet.staticTexts["1,284"].exists)
        XCTAssertTrue(sheet.staticTexts["Test runs from the editor aren’t counted."].exists)
        XCTAssertTrue(sheet.staticTexts["Try it needs a desktop screen. Open this link on a desktop:"].exists)

        let url = sheet.staticTexts["agent-details-url"]
        XCTAssertEqual(url.label, "Link to this agent")
        XCTAssertTrue((url.value as? String ?? "").hasSuffix("/agents/\(Self.systemAgent)"), "\(String(describing: url.value))")
        let copy = app.buttons["agent-details-copy"]
        let useInChat = app.buttons["agent-details-use-in-chat"]
        let window = app.windows.firstMatch.frame
        for button in [copy, useInChat] {
            XCTAssertTrue(button.isHittable)
            XCTAssertTrue(window.contains(button.frame), "\(button.identifier) is cut off: \(button.frame)")
        }
        XCTAssertEqual(copy.frame.minY, useInChat.frame.minY, accuracy: 1)
        shot(app, "details-sheet-light")

        // Reading the pasteboard here would wait on the system's paste prompt; the run script
        // checks it from the host (`simctl pbpaste`) instead.
        copy.tap()
        let copied = expectation(for: NSPredicate(format: "label == %@", "✓ Copied"), evaluatedWith: copy)
        wait(for: [copied], timeout: 2)

        app.buttons["agent-details-close"].tap()
        XCTAssertTrue(sheet.waitForNonExistence(timeout: 5))
    }

    @MainActor
    func testNoNodeTypeCodeAndNoEditControlsAnywhere() throws {
        let app = launch()
        XCTAssertTrue(app.buttons["agent-tile-toggle-\(Self.systemAgent)"].waitForExistence(timeout: 10))
        var everything: [String] = []
        for id in [Self.systemAgent, "GRPCLAIMTEMPLATE", Self.hundredSteps, "GRPDEEPRESEARCH"] {
            let toggle = app.buttons["agent-tile-toggle-\(id)"]
            for _ in 0..<6 where !(toggle.exists && toggle.isHittable) { app.swipeUp() }
            toggle.tap()
            everything.append(app.debugDescription)
        }
        openTheCodingAgent(app)
        everything.append(app.debugDescription)
        for code in Self.nodeTypeCodes {
            XCTAssertFalse(everything.contains { $0.contains(code) }, "\(code) shows")
        }
        for word in ["Edit", "Fork", "Import", "Export", "Try it", "Use template"] {
            XCTAssertFalse(app.buttons[word].exists, "\(word) shows")
        }
    }

    @MainActor
    func testAHundredStepAgentFitsOneRowCollapsedAndStaysShortExpanded() throws {
        let app = launch()
        let toggle = app.buttons["agent-tile-toggle-\(Self.hundredSteps)"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        XCTAssertEqual(toggle.value as? String, "Intake → +97 steps → Writer ↻8 → Final check → End")
        // One line, under 24pt, plus the 15pt above and below that make the toggle a 44pt target.
        XCTAssertLessThan(toggle.frame.height, 24 + 30, "the collapsed path wraps")
        XCTAssertEqual(app.staticTexts["agent-tile-usage-\(Self.hundredSteps)"].label, "100 steps · Never used")

        toggle.tap()
        let steps = app.otherElements["agent-tile-steps-\(Self.hundredSteps)"]
        XCTAssertTrue(steps.waitForExistence(timeout: 5))
        let chips = steps.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "agent-step-"))
        XCTAssertEqual(chips.allElementsBoundByIndex.map(\.identifier),
                       ["agent-step-intake", "agent-step-folded", "agent-step-writer", "agent-step-final"])
        shot(app, "hundred-steps-light")
    }

    @MainActor
    func testTheUsageLinesMatchTheWeb() throws {
        let app = launch()
        XCTAssertTrue(app.buttons["agent-tile-toggle-\(Self.systemAgent)"].waitForExistence(timeout: 10))
        XCTAssertEqual(app.staticTexts["agent-tile-usage-\(Self.systemAgent)"].label, "2 steps · Used 1,284 times")
        XCTAssertEqual(app.staticTexts["agent-tile-usage-GRPCLAIMTEMPLATE"].label, "9 steps · Never used")
        XCTAssertTrue(app.staticTexts["last Nov 28"].exists)
    }

    /// UA-324: a coding agent is listed under Code, not Conversation, and isn't offered for a chat.
    @MainActor
    func testACodingAgentIsListedUnderCodeAndNotOfferedForAChat() throws {
        let app = launch()
        XCTAssertTrue(app.buttons["agent-tile-toggle-\(Self.systemAgent)"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Conversation · 4"].exists)
        XCTAssertFalse(app.buttons["agent-tile-toggle-\(Self.codingAgent)"].exists)

        openTheCodingAgent(app, menuShot: "code-menu-light")
        XCTAssertTrue(app.staticTexts["Code · 1"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["agent-tile-toggle-\(Self.systemAgent)"].exists)
        XCTAssertFalse(app.buttons["agent-tile-toggle-GRPDEEPRESEARCH"].exists)
        shot(app, "code-category-light")

        app.buttons["agents-details-button"].tap()
        let sheet = app.descendants(matching: .any).matching(identifier: "agent-details-sheet").firstMatch
        XCTAssertTrue(sheet.waitForExistence(timeout: 5))
        XCTAssertTrue(sheet.staticTexts["Fix the build"].exists)
        XCTAssertTrue(app.buttons["agent-details-copy"].exists)
        XCTAssertFalse(app.buttons["agent-details-use-in-chat"].exists, "a Code agent offers Use in chat")
        shot(app, "code-agent-details-light")
    }

    @MainActor
    func testTheTemplatesFilterShowsOnlyTemplates() throws {
        let app = launch()
        XCTAssertTrue(app.buttons["agent-tile-toggle-\(Self.systemAgent)"].waitForExistence(timeout: 10))
        app.buttons["Templates"].tap()
        XCTAssertTrue(app.buttons["agent-tile-toggle-GRPCLAIMTEMPLATE"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["agent-tile-toggle-\(Self.systemAgent)"].exists)
        app.buttons["Created by me"].tap()
        XCTAssertTrue(app.buttons["agent-tile-toggle-\(Self.hundredSteps)"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["agent-tile-toggle-GRPCLAIMTEMPLATE"].exists)
    }

    /// UA-82: a tile below the fold isn't built yet, and picking its agent in the menu still
    /// brings it in, expanded, its top just below the overlay header.
    @MainActor
    func testPickingAnAgentInTheMenuBringsItsOffScreenTileUnderTheHeader() throws {
        let app = launch()
        let hundred = app.buttons["agent-tile-toggle-\(Self.hundredSteps)"]
        XCTAssertTrue(hundred.waitForExistence(timeout: 10))
        hundred.tap()
        XCTAssertTrue(app.otherElements["agent-tile-steps-\(Self.hundredSteps)"].waitForExistence(timeout: 5))

        for (name, graphId) in [("Deep research", "GRPDEEPRESEARCH"), ("Claim comparison", "GRPCLAIMTEMPLATE")] {
            app.buttons["Menu"].tap()
            let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "\(name),")).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 5))
            row.tap()

            let steps = app.otherElements["agent-tile-steps-\(graphId)"]
            XCTAssertTrue(steps.waitForExistence(timeout: 5), "\(name) is expanded")
            let title = app.staticTexts[name].firstMatch
            XCTAssertTrue(title.waitForExistence(timeout: 5))
            let header = app.staticTexts["mobile-header-title"].frame
            XCTAssertTrue(title.isHittable, "\(name) is on screen")
            XCTAssertGreaterThan(title.frame.minY, header.maxY, "\(name) is below the header")
        }
        shot(app, "menu-pick-light")
    }

    @MainActor
    func testDarkScreenshots() throws {
        let app = launch(theme: "dark")
        let toggle = app.buttons["agent-tile-toggle-\(Self.systemAgent)"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        toggle.tap()
        shot(app, "expanded-dark")
        app.buttons["agents-details-button"].tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "agent-details-sheet").firstMatch.waitForExistence(timeout: 5))
        shot(app, "details-sheet-dark")
    }
}
