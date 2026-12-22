import XCTest

/// The agent editor against the local stack. Skipped unless the run passes a dev access token as
/// `TEST_RUNNER_EDITOR_TOKEN`. `testForkTheSystemAgent` forks `TEST_RUNNER_EDITOR_SYSTEM`; the
/// other tests edit `TEST_RUNNER_EDITOR_AGENT` (a fork made for the run) and commit what they
/// changed, which the run reads back from the API. Screenshots go to `TEST_RUNNER_EDITOR_OUT`.
final class AgentEditorLiveUITests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }
    private var token: String { env["EDITOR_TOKEN"] ?? "" }
    private var outDir: String? { env["EDITOR_OUT"] }

    override func setUpWithError() throws {
        continueAfterFailure = false
        try XCTSkipIf(token.isEmpty, "Needs TEST_RUNNER_EDITOR_TOKEN and the local stack")
        XCUIDevice.shared.orientation = .portrait
    }

    @MainActor
    private func launch(_ agentId: String, theme: String = "light") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-debugAccessToken", token, "-editAgentId", agentId, "--ui-testing", "--no-autofocus", "-theme", theme]
        app.launch()
        XCTAssertTrue(app.otherElements["agent-steps"].waitForExistence(timeout: 40))
        return app
    }

    private func agent() throws -> String {
        let id = env["EDITOR_AGENT"] ?? ""
        try XCTSkipIf(id.isEmpty, "Needs TEST_RUNNER_EDITOR_AGENT")
        return id
    }

    @MainActor
    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = app.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let outDir {
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: outDir).appendingPathComponent("\(name).png"))
            try? app.debugDescription.write(toFile: "\(outDir)/\(name).txt", atomically: true, encoding: .utf8)
        }
    }

    @MainActor
    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id].firstMatch
    }

    /// Scrolls until the element is on screen, then taps it.
    @MainActor
    private func tap(_ app: XCUIApplication, _ id: String, file: StaticString = #filePath, line: UInt = #line) {
        let target = element(app, id)
        XCTAssertTrue(target.waitForExistence(timeout: 10), "missing \(id)", file: file, line: line)
        reveal(app, target)
        target.tap()
    }

    @MainActor
    private func reveal(_ app: XCUIApplication, _ target: XCUIElement) {
        var tries = 0
        while !target.isHittable && tries < 12 {
            if target.frame.minY > app.frame.height * 0.6 || target.frame.isEmpty {
                app.swipeUp(velocity: .slow)
            } else {
                app.swipeDown(velocity: .slow)
            }
            tries += 1
        }
    }

    /// Replaces a text field's text, as a person would.
    @MainActor
    private func type(_ app: XCUIApplication, _ id: String, _ text: String, clear: Bool = true) {
        let field = element(app, id)
        XCTAssertTrue(field.waitForExistence(timeout: 10), "missing \(id)")
        reveal(app, field)
        field.tap()
        if clear, let current = field.value as? String, !current.isEmpty {
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count + 2))
        }
        field.typeText(text)
    }

    @MainActor
    private func dismissKeyboard(_ app: XCUIApplication) {
        if app.keyboards.buttons["Done"].exists { app.keyboards.buttons["Done"].tap(); return }
        if app.toolbars.buttons["Done"].exists { app.toolbars.buttons["Done"].tap(); return }
        element(app, "agent-editor-version").tap()
    }

    /// Picks `option` in the menu that `id` opens.
    @MainActor
    private func pick(_ app: XCUIApplication, _ id: String, _ option: String) {
        tap(app, id)
        let button = app.buttons[option].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 5), "missing option \(option)")
        button.tap()
    }

    /// Commits the draft with `message` and waits for the new version.
    @MainActor
    private func commit(_ app: XCUIApplication, _ message: String) {
        sleep(2)
        type(app, "agent-draft-message", message)
        dismissKeyboard(app)
        let button = app.buttons["agent-draft-commit"]
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        XCTAssertTrue(button.isEnabled, "Commit is disabled")
        button.tap()
        let status = element(app, "agent-editor-version")
        let committed = NSPredicate(format: "label BEGINSWITH 'v'")
        expectation(for: committed, evaluatedWith: status)
        waitForExpectations(timeout: 30)
    }

    @MainActor
    private func openStep(_ app: XCUIApplication, _ name: String) {
        let toggle = app.buttons["Edit \(name)"].firstMatch
        XCTAssertTrue(toggle.waitForExistence(timeout: 10), "no step \(name)")
        reveal(app, toggle)
        toggle.tap()
    }

    // MARK: Fork

    @MainActor
    func testForkTheSystemAgent() throws {
        let system = env["EDITOR_SYSTEM"] ?? ""
        try XCTSkipIf(system.isEmpty, "Needs TEST_RUNNER_EDITOR_SYSTEM")
        let app = launch(system)
        XCTAssertFalse(app.buttons["agent-draft-commit"].exists)
        snap(app, "system-readonly")
        tap(app, "agent-editor-fork")
        XCTAssertTrue(app.buttons["agent-draft-commit"].waitForExistence(timeout: 30))
        snap(app, "fork-open")
    }
}
