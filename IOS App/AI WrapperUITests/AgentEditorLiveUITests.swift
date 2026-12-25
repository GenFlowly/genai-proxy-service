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

    /// The control `id` names: a button, switch or field before a label that shares its id.
    @MainActor
    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        for query in [app.buttons, app.switches, app.textFields, app.textViews] where query[id].exists {
            return query[id].firstMatch
        }
        return app.descendants(matching: .any)[id].firstMatch
    }

    /// Scrolls until the element is on screen, then taps it.
    @MainActor
    private func tap(_ app: XCUIApplication, _ id: String, file: StaticString = #filePath, line: UInt = #line) {
        let target = element(app, id)
        XCTAssertTrue(target.waitForExistence(timeout: 10), "missing \(id)", file: file, line: line)
        reveal(app, target)
        target.tap()
    }

    /// Scrolls until the element sits between the header and the bar of actions.
    @MainActor
    private func reveal(_ app: XCUIApplication, _ target: XCUIElement) {
        let top: CGFloat = 130
        let bottom = app.frame.height - 150
        var tries = 0
        while tries < 16 {
            let frame = target.frame
            if target.isHittable && frame.minY >= top && frame.maxY <= bottom { return }
            if frame.isEmpty || frame.maxY > bottom {
                app.swipeUp(velocity: .slow)
            } else {
                app.swipeDown(velocity: .slow)
            }
            tries += 1
        }
    }

    /// Scrolls until `target` sits just under the navigation bar, so a screenshot shows what follows it.
    @MainActor
    private func toTop(_ app: XCUIApplication, _ target: XCUIElement) {
        reveal(app, target)
        let height = app.frame.height
        for _ in 0..<6 {
            let distance = target.frame.minY - 120
            if distance < 24 { return }
            let step = min(distance, height * 0.55)
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.96, dy: 0.8))
            let end = start.withOffset(CGVector(dx: 0, dy: -step))
            start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.3)
        }
    }

    /// The text field or view `id` names.
    @MainActor
    private func field(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        if app.textFields[id].exists { return app.textFields[id] }
        if app.textViews[id].exists { return app.textViews[id] }
        let field = app.textFields[id]
        if field.waitForExistence(timeout: 5) { return field }
        return app.textViews[id]
    }

    /// Replaces a text field's text, as a person would.
    @MainActor
    private func type(_ app: XCUIApplication, _ id: String, _ text: String, clear: Bool = true) {
        let field = field(app, id)
        if !field.waitForExistence(timeout: 10) { snap(app, "missing-field") }
        XCTAssertTrue(field.exists, "missing \(id)")
        reveal(app, field)
        field.tap()
        // Deleting from near the end until the field is empty, wherever the tap put the cursor.
        for attempt in 0..<4 {
            guard clear, let current = field.value as? String, !current.isEmpty, current != field.placeholderValue else { break }
            if attempt > 0 {
                field.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: field.elementType == .textView ? 0.9 : 0.5)).tap()
            }
            if !field.hasKeyboardFocusNow { field.tap() }
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count + 2))
        }
        if !field.hasKeyboardFocusNow { field.tap() }
        if !text.isEmpty { field.typeText(text) }
    }

    /// Leaves the field being typed in, as tapping elsewhere does.
    @MainActor
    private func dismissKeyboard(_ app: XCUIApplication) {
        if app.keyboards.buttons["Done"].exists { app.keyboards.buttons["Done"].tap(); return }
        if app.keyboards.buttons["done"].exists { app.keyboards.buttons["done"].tap(); return }
        if app.toolbars.buttons["Done"].exists { app.toolbars.buttons["Done"].tap(); return }
        let header = app.staticTexts["Edit agent"].firstMatch
        if header.exists { header.tap() }
        if app.keyboards.count > 0 { app.swipeDown(velocity: .fast) }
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
        sleep(3)
        snap(app, "after-commit-tap")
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

    /// The menu `id` names (else the one labelled `label`), then `option` in it.
    @MainActor
    private func pickMenu(_ app: XCUIApplication, _ id: String, label: String? = nil, _ option: String) {
        var target = element(app, id)
        if !target.waitForExistence(timeout: 5), let label { target = app.buttons[label].firstMatch }
        XCTAssertTrue(target.waitForExistence(timeout: 5), "missing menu \(id)")
        reveal(app, target)
        target.tap()
        var button = app.buttons[option].firstMatch
        if !button.waitForExistence(timeout: 5) {
            button = app.buttons.matching(NSPredicate(format: "label BEGINSWITH[c] %@", option)).firstMatch
        }
        // A long menu only builds the rows on screen: scroll it until the option shows.
        var scrolls = 0
        while !button.exists && scrolls < 25, let menu = app.collectionViews.allElementsBoundByIndex.last {
            menu.swipeUp(velocity: .slow)
            scrolls += 1
            button = app.buttons.matching(NSPredicate(format: "label ==[c] %@ OR label BEGINSWITH[c] %@", option, option)).firstMatch
        }
        if !button.exists { snap(app, "missing-option") }
        XCTAssertTrue(button.exists, "missing option \(option)")
        button.tap()
    }

    /// A model from the vendor's list, or typed in when the vendor's models aren't known.
    @MainActor
    private func chooseModel(_ app: XCUIApplication, _ id: String, _ model: String) {
        sleep(2)
        if app.textFields[id].exists {
            type(app, id, model)
            dismissKeyboard(app)
        } else {
            pickMenu(app, id, model)
        }
    }

    /// The step id behind the step named `name`.
    @MainActor
    private func stepId(_ app: XCUIApplication, _ name: String) -> String {
        let toggle = app.buttons["Edit \(name)"].firstMatch.exists ? app.buttons["Edit \(name)"].firstMatch : app.buttons["Close \(name)"].firstMatch
        XCTAssertTrue(toggle.waitForExistence(timeout: 10), "no step \(name)")
        return String(toggle.identifier.dropFirst("agent-steps-toggle-".count))
    }

    @MainActor
    private func tab(_ app: XCUIApplication, _ step: String, _ name: String) {
        tap(app, "agent-steps-llm-\(step)-tab-\(name)")
    }

    /// Adds a step of `choice` at the connector `key`.
    @MainActor
    private func addStep(_ app: XCUIApplication, at key: String, _ choice: String) {
        tap(app, "agent-steps-add-\(key)")
        let item = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", choice)).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 5), "no choice \(choice)")
        item.tap()
    }

    @MainActor
    private func stepAction(_ app: XCUIApplication, _ id: String, _ action: String) {
        tap(app, "agent-steps-actions-\(id)")
        let item = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", action)).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 5), "no action \(action)")
        item.tap()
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
        XCTAssertTrue(app.buttons["agent-draft-commit"].waitForExistence(timeout: 60))
        snap(app, "fork-open")
    }

    // MARK: Agent settings and steps

    private static let instruction = "Balanced Take"
    private static let versioned = "[acceptance] Early-Stage AI/Tech VC (iOS)"

    @MainActor
    func test01AgentSettings() throws {
        let app = launch(try agent())
        type(app, "agent-editor-name", "UA433 editor test")
        dismissKeyboard(app)
        pickMenu(app, "agent-editor-category", label: "Category", "Memory")
        type(app, "agent-editor-max-rounds", "30")
        dismissKeyboard(app)
        type(app, "agent-steps-start-name", "Question\n")
        snap(app, "01-agent-settings")
        commit(app, "UA-433 agent settings")
    }

    /// Adds Memory at the start, moves it down, adds an LLM Loop after Memory with an
    /// instruction (a GENERATION step needs one to commit), then removes the second Memory.
    @MainActor
    func test02Steps() throws {
        let app = launch(try agent())
        let memory = stepId(app, "Memory")
        addStep(app, at: "start", "Memory")
        let second = stepId(app, "Memory 2")
        stepAction(app, second, "Move down")
        addStep(app, at: memory, "LLM Loop")
        let loop = stepId(app, "LLM Loop")
        tab(app, loop, "instruction")
        pickMenu(app, "agent-steps-llm-\(loop)-instruction", label: "System Prompt", Self.instruction)
        stepAction(app, second, "Remove")
        let confirm = app.buttons["Remove"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertFalse(app.buttons["Edit Memory 2"].waitForExistence(timeout: 2))
        snap(app, "02-steps")
        commit(app, "UA-433 add, move and remove steps")
    }

    /// Commits the draft the agent has: for a run that stopped before its commit.
    @MainActor
    func test00CommitDraft() throws {
        let app = launch(try agent())
        commit(app, env["EDITOR_MESSAGE"] ?? "UA-433 commit")
    }

    // MARK: LLM step

    @MainActor
    func test03LlmInstruction() throws {
        let app = launch(try agent())
        let loop = stepId(app, "LLM Loop")
        openStep(app, "LLM Loop")
        tab(app, loop, "instruction")
        pickMenu(app, "agent-steps-llm-\(loop)-instruction", label: "System Prompt", Self.versioned)
        tap(app, "agent-steps-llm-\(loop)-pin-version")
        type(app, "agent-steps-llm-\(loop)-version-input", "3")
        dismissKeyboard(app)
        pickMenu(app, "agent-steps-llm-\(loop)-helper", label: "Runs as a helper", "checker")
        pickMenu(app, "agent-steps-llm-\(loop)-vendor", label: "Model preference", "OpenAI")
        chooseModel(app, "agent-steps-llm-\(loop)-model", "gpt-5.4-nano")
        pickMenu(app, "agent-steps-llm-\(loop)-thinking", label: "Reasoning effort", "Low")
        pickMenu(app, "agent-steps-llm-\(loop)-creativity", label: "Creativity", "Low · steady responses")
        type(app, "agent-steps-llm-\(loop)-temperature", "0.3")
        dismissKeyboard(app)
        type(app, "agent-steps-field-max_tokens-\(loop)", "8")
        dismissKeyboard(app)
        snap(app, "03-llm-instruction")
        commit(app, "UA-433 instruction, helper, model, reasoning, creativity, temperature, max tokens")
    }

    @MainActor
    func test04LlmPrompt() throws {
        let app = launch(try agent())
        let loop = stepId(app, "LLM Loop")
        openStep(app, "LLM Loop")
        tab(app, loop, "prompt")
        type(app, "agent-steps-llm-\(loop)-reads-editor", "Summarize: ")
        tap(app, "agent-steps-llm-\(loop)-reads-picker-toggle")
        let pick = element(app, "agent-steps-llm-\(loop)-reads-pick-current_date")
        XCTAssertTrue(pick.waitForExistence(timeout: 10))
        pick.tap()
        tap(app, "agent-steps-llm-\(loop)-history")
        tap(app, "agent-steps-llm-\(loop)-preview-toggle")
        snap(app, "04-llm-prompt")
        commit(app, "UA-433 prompt and earlier chat")
    }

    @MainActor
    func test05LlmTools() throws {
        let app = launch(try agent())
        let id = stepId(app, "Agent")
        openStep(app, "Agent")
        tab(app, id, "tools")
        tap(app, "agent-steps-llm-\(id)-tool-memories")
        tap(app, "agent-steps-llm-\(id)-tool-similarity")
        type(app, "agent-steps-llm-\(id)-similarity-threshold", "0.9")
        dismissKeyboard(app)
        tap(app, "agent-steps-llm-\(id)-tool-web-ask")
        type(app, "agent-steps-llm-\(id)-searches", "4")
        dismissKeyboard(app)
        type(app, "agent-steps-llm-\(id)-search-cap", "25")
        dismissKeyboard(app)
        type(app, "agent-steps-llm-\(id)-result-chars", "12000")
        dismissKeyboard(app)
        tap(app, "agent-steps-llm-\(id)-own-tool-e2e_echo_word")
        tap(app, "agent-steps-llm-\(id)-own-tool-e2e_echo_word-ask")
        let mcp = app.switches.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND NOT (identifier ENDSWITH %@)", "agent-steps-llm-\(id)-own-tool-deepwiki_", "-ask")).firstMatch
        XCTAssertTrue(mcp.waitForExistence(timeout: 10))
        reveal(app, mcp)
        mcp.tap()
        tap(app, "agent-steps-llm-\(id)-helpers-add")
        let check = element(app, "agent-steps-llm-\(id)-helpers-picker-check-HLP2623BAACD567")
        XCTAssertTrue(check.waitForExistence(timeout: 10))
        check.tap()
        app.buttons["agent-steps-llm-\(id)-helpers-picker-done"].tap()
        snap(app, "05-llm-tools")
        commit(app, "UA-433 tools, ask before, budgets, own tools, helper")
    }

    @MainActor
    func test06LlmResponse() throws {
        let app = launch(try agent())
        let loop = stepId(app, "LLM Loop")
        openStep(app, "LLM Loop")
        tab(app, loop, "response")
        tap(app, "agent-steps-llm-\(loop)-output-field-add")
        type(app, "agent-steps-llm-\(loop)-output-field-field-label", "Summary length")
        dismissKeyboard(app)
        pickMenu(app, "agent-steps-llm-\(loop)-output-field-summary_length-type", "One of")
        type(app, "agent-steps-llm-\(loop)-output-field-summary_length-choices", "Short, Long")
        dismissKeyboard(app)
        type(app, "agent-steps-llm-\(loop)-output-field-summary_length-description", "How long it is")
        dismissKeyboard(app)
        snap(app, "06-llm-response")
        commit(app, "UA-433 response fields")
    }

    @MainActor
    func test07Rules() throws {
        let app = launch(try agent())
        let id = stepId(app, "Agent")
        openStep(app, "Agent")
        tab(app, id, "rules")
        tap(app, "agent-steps-llm-\(id)-reset-rules")
        tap(app, "agent-steps-llm-\(id)-rule-cite")
        tap(app, "agent-steps-llm-\(id)-view-text")
        tap(app, "agent-steps-llm-\(id)-rules-text-custom")
        type(app, "agent-steps-llm-\(id)-rules-text-custom-input", "Answer in British English.")
        tap(app, "agent-steps-llm-\(id)-rules-text-custom-add")
        snap(app, "07-rules")
        commit(app, "UA-433 working rules")
    }

    @MainActor
    func test08LoopBox() throws {
        let app = launch(try agent())
        let id = stepId(app, "Agent")
        openStep(app, "Agent")
        type(app, "agent-steps-llm-\(id)-max-rounds", "12")
        dismissKeyboard(app)
        type(app, "agent-steps-llm-\(id)-turn-tokens", "100000")
        dismissKeyboard(app)
        type(app, "agent-steps-llm-\(id)-compact-after", "500")
        dismissKeyboard(app)
        type(app, "agent-steps-llm-\(id)-compact-model", "gpt-5.4-nano")
        dismissKeyboard(app)
        snap(app, "08-loop-box")
        commit(app, "UA-433 round cap, token budget, summarizing")
    }

    // MARK: Memory, Approval, Route

    @MainActor
    func test09Memory() throws {
        let app = launch(try agent())
        let id = stepId(app, "Memory")
        openStep(app, "Memory")
        type(app, "agent-steps-field-max_memories-\(id)", "150")
        dismissKeyboard(app)
        type(app, "agent-steps-field-recall_top_k-\(id)", "2")
        dismissKeyboard(app)
        type(app, "agent-steps-field-recall_min_score-\(id)", "0.6")
        dismissKeyboard(app)
        type(app, "agent-steps-field-recall_recency_weight-\(id)", "0.5")
        dismissKeyboard(app)
        type(app, "agent-steps-field-recall_half_life_days-\(id)", "14")
        dismissKeyboard(app)
        snap(app, "09-memory")
        commit(app, "UA-433 memory settings")
    }

    @MainActor
    func test10Approval() throws {
        let app = launch(try agent())
        let loop = stepId(app, "LLM Loop")
        addStep(app, at: loop, "Approval")
        let id = stepId(app, "Approval")
        type(app, "agent-steps-approval-question-\(id)-editor", "Send this?")
        pickMenu(app, "agent-steps-approval-\(id)-send-back", "Nowhere")
        pickMenu(app, "agent-steps-approval-\(id)-send-back", "LLM Loop")
        pickMenu(app, "agent-steps-approval-\(id)-rounds", "4")
        snap(app, "10-approval")
        commit(app, "UA-433 approval step")
    }

    @MainActor
    func test11Route() throws {
        let app = launch(try agent())
        let memory = stepId(app, "Memory")
        addStep(app, at: memory, "Route")
        let id = stepId(app, "Route")
        let settings = "agent-steps-route-settings-\(id)"
        sleep(3)
        pickMenu(app, "\(settings)-path-path_1-key", "Question")
        pickMenu(app, "\(settings)-path-path_1-op", "contains")
        type(app, "\(settings)-path-path_1-value", "refund")
        dismissKeyboard(app)
        tap(app, "\(settings)-add-path")
        pickMenu(app, "\(settings)-path-path_2-op", "is empty")
        tap(app, "\(settings)-path-path_2-up")
        tap(app, "\(settings)-add-path")
        tap(app, "\(settings)-path-path_3-remove")
        snap(app, "11-route")
        commit(app, "UA-433 route step")
    }

    // MARK: Flow steps

    @MainActor
    func test12ForEach() throws {
        let app = launch(try agent())
        addStep(app, at: "start", "For each")
        let id = stepId(app, "For each")
        tap(app, "agent-steps-add-item-\(id)")
        pickMenu(app, "agent-steps-item-vendor-\(id)", "OpenAI")
        chooseModel(app, "agent-steps-item-model-\(id)", "gpt-5.4-nano")
        tap(app, "agent-steps-item-add-\(id)")
        tap(app, "agent-steps-add-item-\(id)")
        pickMenu(app, "agent-steps-item-vendor-\(id)", "OpenAI")
        chooseModel(app, "agent-steps-item-model-\(id)", "gpt-5.4-mini")
        tap(app, "agent-steps-item-add-\(id)")
        tap(app, "agent-steps-item-edit-\(id)-1")
        chooseModel(app, "agent-steps-item-model-\(id)", "gpt-5.4-nano")
        tap(app, "agent-steps-item-add-\(id)")
        tap(app, "agent-steps-item-remove-\(id)-1")
        type(app, "agent-steps-label-input-\(id)", "{item.vendor} run")
        dismissKeyboard(app)
        type(app, "agent-steps-maxParallel-\(id)", "3")
        dismissKeyboard(app)
        type(app, "agent-steps-maxItems-\(id)", "12")
        dismissKeyboard(app)
        type(app, "agent-steps-minKeyedVendors-\(id)", "1")
        dismissKeyboard(app)
        type(app, "agent-steps-saves-\(id)", "Vendor results\n")
        tap(app, "agent-steps-blind-switch-\(id)")
        let inner = stepId(app, "Step")
        openStep(app, "Step")
        tab(app, inner, "instruction")
        pickMenu(app, "agent-steps-llm-\(inner)-instruction", label: "System Prompt", Self.instruction)
        snap(app, "12-for-each")
        commit(app, "UA-433 for each step")
    }

    @MainActor
    func test13Parallel() throws {
        let app = launch(try agent())
        addStep(app, at: "start", "Parallel")
        let id = stepId(app, "Parallel")
        tap(app, "agent-steps-add-branch-\(id)")
        for name in ["Step 1", "Step 2", "Step 3"] {
            let step = stepId(app, name)
            openStep(app, name)
            tab(app, step, "instruction")
            pickMenu(app, "agent-steps-llm-\(step)-instruction", label: "System Prompt", Self.instruction)
        }
        snap(app, "13-parallel")
        commit(app, "UA-433 parallel step")
    }

    @MainActor
    func test14Loop() throws {
        let app = launch(try agent())
        addStep(app, at: "start", "Loop")
        let id = stepId(app, "Loop")
        pickMenu(app, "agent-steps-loop-type-\(id)", "is true")
        pickMenu(app, "agent-steps-loop-type-\(id)", "is empty")
        pickMenu(app, "agent-steps-loop-type-\(id)", "is")
        type(app, "agent-steps-loop-value-\(id)", "approved, done")
        dismissKeyboard(app)
        type(app, "agent-steps-loop-cap-\(id)", "4")
        dismissKeyboard(app)
        let inner = stepId(app, "Step")
        openStep(app, "Step")
        tab(app, inner, "instruction")
        pickMenu(app, "agent-steps-llm-\(inner)-instruction", label: "System Prompt", Self.instruction)
        snap(app, "14-loop")
        commit(app, "UA-433 loop step")
    }

    @MainActor
    func test15AnswersThePerson() throws {
        let app = launch(try agent())
        let loop = stepId(app, "LLM Loop")
        openStep(app, "LLM Loop")
        tab(app, loop, "response")
        tap(app, "agent-steps-llm-\(loop)-answers")
        snap(app, "15-answers")
        commit(app, "UA-433 LLM Loop answers the person")
    }

    @MainActor
    func test20LoopExitIsTrue() throws {
        let app = launch(try agent())
        let id = stepId(app, "Loop")
        openStep(app, "Loop")
        pickMenu(app, "agent-steps-loop-type-\(id)", "is true")
        XCTAssertFalse(app.textFields["agent-steps-loop-value-\(id)"].exists)
        snap(app, "20-loop-true")
        commit(app, "UA-433 loop exits when true")
    }

    /// A tool the account no longer has is listed under Not available and can be turned off.
    @MainActor
    func test21TurnOffAnUnavailableTool() throws {
        let app = launch(try agent())
        let id = stepId(app, "Agent")
        openStep(app, "Agent")
        tab(app, id, "tools")
        let unavailable = element(app, "agent-steps-llm-\(id)-unavailable-tool-e2e_echo_word")
        XCTAssertTrue(unavailable.waitForExistence(timeout: 10))
        reveal(app, unavailable)
        snap(app, "21-not-available")
        unavailable.tap()
        commit(app, "UA-433 turn off a tool that is gone")
    }

    /// The answering step's reply is the answer only without fields: removing its field lets it answer.
    @MainActor
    func test22RemoveTheResponseField() throws {
        let app = launch(try agent())
        let loop = stepId(app, "LLM Loop")
        openStep(app, "LLM Loop")
        tab(app, loop, "response")
        tap(app, "agent-steps-llm-\(loop)-output-field-summary_length-remove")
        snap(app, "22-response-answers")
        commit(app, "UA-433 LLM Loop answers the person")
    }

    /// An inline instruction on a step that doesn't answer, Follow latest, and renaming the
    /// value a step saves.
    @MainActor
    func test23InlineInstructionAndSavedAs() throws {
        let app = launch(try agent())
        let agentId = stepId(app, "Agent")
        openStep(app, "Agent")
        tab(app, agentId, "instruction")
        pickMenu(app, "agent-steps-llm-\(agentId)-instruction", label: "System Prompt", "＋ Create new inline instruction")
        type(app, "agent-steps-llm-\(agentId)-inline-instruction", "Be brief.")
        dismissKeyboard(app)
        tab(app, agentId, "response")
        type(app, "agent-steps-llm-\(agentId)-saved-as", "Agent notes\n")
        tap(app, "agent-steps-toggle-\(agentId)")
        let loop = stepId(app, "LLM Loop")
        openStep(app, "LLM Loop")
        tab(app, loop, "instruction")
        tap(app, "agent-steps-llm-\(loop)-follow-latest")
        snap(app, "23-inline-saved-as")
        commit(app, "UA-433 inline instruction, follow latest, saved as")
    }

    /// A new helper saved to the library from a step, and listed on it.
    @MainActor
    func test24NewHelper() throws {
        let app = launch(try agent())
        let id = stepId(app, "Agent")
        openStep(app, "Agent")
        tab(app, id, "tools")
        tap(app, "agent-steps-llm-\(id)-helpers-new")
        let form = "agent-steps-llm-\(id)-helpers-form"
        type(app, "\(form)-name", "UA433 helper")
        dismissKeyboard(app)
        type(app, "\(form)-description", "Checks one fact for the UA-433 test.")
        dismissKeyboard(app)
        tap(app, "\(form)-tool-todos")
        type(app, "\(form)-rounds", "3")
        dismissKeyboard(app)
        snap(app, "24-new-helper")
        tap(app, "\(form)-save")
        XCTAssertFalse(element(app, "\(form)-save").waitForExistence(timeout: 2) && element(app, "\(form)-save").isHittable)
        sleep(3)
        commit(app, "UA-433 a new helper")
    }

    /// A draft the server refuses (put there with the API): Commit shows the server's reason in
    /// the app's words, and the stored agent stays as it was.
    @MainActor
    func test25ServerRefusesTheDraft() throws {
        let expected = env["EDITOR_EXPECT"] ?? ""
        try XCTSkipIf(expected.isEmpty, "Needs TEST_RUNNER_EDITOR_EXPECT")
        let app = launch(try agent())
        sleep(2)
        type(app, "agent-draft-message", "UA-433 server refusal")
        dismissKeyboard(app)
        let button = app.buttons["agent-draft-commit"]
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        button.tap()
        let error = app.descendants(matching: .any)["agent-editor-error"].firstMatch
        XCTAssertTrue(error.waitForExistence(timeout: 30))
        reveal(app, error)
        snap(app, "25-refused-\(env["EDITOR_SHOT"] ?? "error")")
        XCTAssertEqual(error.label, expected)
    }

    /// Editing a helper from its card saves it to the library; Delete is refused while a committed
    /// agent uses it, and works once none does.
    @MainActor
    func test26EditAndDeleteAHelper() throws {
        let helper = env["EDITOR_HELPER"] ?? ""
        try XCTSkipIf(helper.isEmpty, "Needs TEST_RUNNER_EDITOR_HELPER")
        let app = launch(try agent())
        let id = stepId(app, "Agent")
        openStep(app, "Agent")
        tab(app, id, "tools")
        let form = "agent-steps-llm-\(id)-helpers-form"
        tap(app, "agent-steps-llm-\(id)-helpers-edit-\(helper)")
        type(app, "\(form)-description", "Checks one fact for the UA-433 test, edited.")
        dismissKeyboard(app)
        type(app, "\(form)-rounds", "4")
        dismissKeyboard(app)
        tap(app, "\(form)-save")
        sleep(3)
        // The committed agent uses it, so Delete is refused with the agents that do.
        tap(app, "agent-steps-llm-\(id)-helpers-edit-\(helper)")
        tap(app, "\(form)-delete")
        let error = element(app, "\(form)-error")
        XCTAssertTrue(error.waitForExistence(timeout: 15))
        reveal(app, error)
        snap(app, "26-helper-in-use")
        tap(app, "\(form)-cancel")
        tap(app, "agent-steps-llm-\(id)-helpers-remove-\(helper)")
        commit(app, "UA-433 helper off the agent")
        // Not used by any committed agent now: picked again, then deleted from its card.
        tap(app, "agent-steps-llm-\(id)-helpers-add")
        tap(app, "agent-steps-llm-\(id)-helpers-picker-check-\(helper)")
        tap(app, "agent-steps-llm-\(id)-helpers-picker-done")
        tap(app, "agent-steps-llm-\(id)-helpers-edit-\(helper)")
        tap(app, "\(form)-delete")
        sleep(3)
        XCTAssertFalse(element(app, "agent-steps-llm-\(id)-helpers-card-\(helper)").exists)
        snap(app, "26-helper-deleted")
    }

    /// Tapping below the text in the prompt template puts the cursor at its end, as in any text view.
    @MainActor
    func test27TemplateCursorFollowsTheTap() throws {
        let app = launch(try agent())
        let loop = stepId(app, "LLM Loop")
        openStep(app, "LLM Loop")
        tab(app, loop, "prompt")
        let editor = field(app, "agent-steps-llm-\(loop)-reads-editor")
        reveal(app, editor)
        let before = editor.value as? String ?? ""
        editor.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.92)).tap()
        sleep(1)
        editor.typeText("Z")
        sleep(1)
        let after = editor.value as? String ?? ""
        snap(app, "27-template-cursor")
        XCTAssertEqual(after, before + "Z", "typed at the wrong place: \(after)")
    }

    /// The rest of the controls in one commit: built-in tool switches, fields as JSON, the
    /// working rules' text and reset, a route path moved up, a Loop that ends on an empty list,
    /// and a For each item edited in place.
    @MainActor
    func test28RemainingControls() throws {
        let app = launch(try agent())
        let agentId = stepId(app, "Agent")
        openStep(app, "Agent")
        tab(app, agentId, "tools")
        for tool in ["pdf", "todos", "turns", "askUser"] { tap(app, "agent-steps-llm-\(agentId)-tool-\(tool)") }
        tab(app, agentId, "response")
        tap(app, "agent-steps-llm-\(agentId)-output-json-toggle")
        type(app, "agent-steps-llm-\(agentId)-output-json", #"{"type":"object","properties":{"verdict":{"type":"string","title":"Verdict","description":"approved or done"}},"required":["verdict"],"additionalProperties":false}"#)
        dismissKeyboard(app)
        snap(app, "28-json")
        let jsonError = element(app, "agent-steps-llm-\(agentId)-output-json-error")
        XCTAssertFalse(jsonError.exists, "the typed JSON was refused: \(jsonError.exists ? jsonError.label : "")")
        tap(app, "agent-steps-toggle-\(agentId)")

        let loop = stepId(app, "LLM Loop")
        openStep(app, "LLM Loop")
        tab(app, loop, "rules")
        tap(app, "agent-steps-llm-\(loop)-view-text")
        snap(app, "28-rules-text")
        tap(app, "agent-steps-llm-\(loop)-reset-rules")
        tap(app, "agent-steps-toggle-\(loop)")

        let route = stepId(app, "Route")
        openStep(app, "Route")
        tap(app, "agent-steps-route-settings-\(route)-path-path_1-up")
        tap(app, "agent-steps-toggle-\(route)")

        let repeatId = stepId(app, "Loop")
        openStep(app, "Loop")
        pickMenu(app, "agent-steps-loop-type-\(repeatId)", "is empty")
        tap(app, "agent-steps-toggle-\(repeatId)")

        let each = stepId(app, "For each")
        openStep(app, "For each")
        tap(app, "agent-steps-item-edit-\(each)-0")
        pickMenu(app, "agent-steps-item-vendor-\(each)", "xAI")
        chooseModel(app, "agent-steps-item-model-\(each)", "grok-4.3")
        tap(app, "agent-steps-item-add-\(each)")
        snap(app, "28-for-each-item")
        commit(app, "UA-433 the remaining controls")
    }

    // MARK: Try it, a new agent, the instruction links

    /// Try it on the fork: a question runs the agent (its draft, else the committed version), the
    /// thinking panel shows its steps and tool calls, the response follows, and the run is kept.
    @MainActor
    func test33TryIt() throws {
        let theme = env["EDITOR_THEME"] ?? "light"
        let app = launch(try agent(), theme: theme)
        tap(app, "agent-editor-try-it")
        let status = element(app, "agent-try-it-status-1")
        if env["EDITOR_RUN"] == "1" {
            type(app, "agent-try-it-prompt", "Write a three-item todo list for boiling an egg with your todo tool, then give the steps in one short paragraph.")
            tap(app, "agent-try-it-run")
            XCTAssertTrue(status.waitForExistence(timeout: 20))
            snap(app, "33-try-it-running-\(theme)")
            expectation(for: NSPredicate(format: "label != 'running'"), evaluatedWith: status)
            waitForExpectations(timeout: 300)
        } else {
            XCTAssertTrue(element(app, "agent-try-it-run-1").waitForExistence(timeout: 20))
            tap(app, "agent-try-it-run-1")
        }
        let header = app.descendants(matching: .any)["activity-header"].firstMatch
        XCTAssertTrue(header.waitForExistence(timeout: 30))
        sleep(2)
        header.tap()
        sleep(2)
        snap(app, "ua433-ios-try-it-\(theme)")
        let answer = app.descendants(matching: .any)["agent-try-it-answer"].firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 30))
        reveal(app, answer)
        snap(app, "ua433-ios-try-it-answer-\(theme)")
        let runs = app.descendants(matching: .any)["agent-try-it-runs"].firstMatch
        reveal(app, runs)
        snap(app, "ua433-ios-try-it-runs-\(theme)")
    }

    /// Deletes the fork's kept runs from Try it: one from its row, the rest with Delete all.
    @MainActor
    func test35DeleteTryItRuns() throws {
        let app = launch(try agent())
        tap(app, "agent-editor-try-it")
        XCTAssertTrue(element(app, "agent-try-it-run-1").waitForExistence(timeout: 20))
        if env["EDITOR_DELETE_ALL"] == "1" {
            tap(app, "agent-try-it-more")
            snap(app, "35-try-it-delete-all")
            tap(app, "agent-try-it-delete-all")
        } else {
            tap(app, "agent-try-it-delete-1")
        }
        XCTAssertTrue(element(app, "agent-try-it-run-1").waitForNonExistence(timeout: 20))
        snap(app, "35-try-it-deleted")
    }

    /// The answering step's instruction: "Create new instruction" and "Edit in Instructions" open
    /// the app's Instructions screens over the editor, and closing them comes back to it.
    @MainActor
    func test34InstructionLinks() throws {
        let app = launch(try agent())
        let id = stepId(app, "Agent")
        openStep(app, "Agent")
        tab(app, id, "instruction")
        pickMenu(app, "agent-steps-llm-\(id)-instruction", label: "System Prompt", "＋ Create new instruction")
        let sheet = app.descendants(matching: .any)["instruction-screen-sheet"].firstMatch
        XCTAssertTrue(sheet.waitForExistence(timeout: 15))
        sleep(2)
        snap(app, "34-create-instruction")
        app.buttons["Cancel"].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(sheet.waitForNonExistence(timeout: 15))
        pickMenu(app, "agent-steps-llm-\(id)-instruction", label: "System Prompt", Self.instruction)
        tap(app, "agent-steps-llm-\(id)-instruction-edit")
        XCTAssertTrue(sheet.waitForExistence(timeout: 15))
        sleep(3)
        snap(app, "34-edit-instruction")
        app.buttons.matching(NSPredicate(format: "label == 'Back'")).element(boundBy: app.buttons.matching(NSPredicate(format: "label == 'Back'")).count - 1)
            .coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(sheet.waitForNonExistence(timeout: 15))
        XCTAssertTrue(app.otherElements["agent-steps"].exists)
        snap(app, "34-back-in-editor")
    }

    /// A conversation agent's new LLM step with no instruction commits.
    @MainActor
    func test30LlmStepWithoutAnInstruction() throws {
        let app = launch(try agent())
        addStep(app, at: "start", "LLM Loop")
        snap(app, "30-llm-no-instruction")
        commit(app, "UA-433 an LLM step with no instruction")
    }

    /// Create agent in the Agents menu opens a blank editor; a step and Save store it, and it
    /// opens as the saved agent.
    @MainActor
    func test31CreateANewAgent() throws {
        let theme = env["EDITOR_THEME"] ?? "light"
        let app = XCUIApplication()
        // Signed in, the app launches on a new chat rather than the L1 Menu.
        app.launchArguments = ["-debugAccessToken", token, "--ui-testing", "--no-autofocus", "-theme", theme, "-route", "agentsmenu"]
        app.launch()
        tap(app, "menu-create-agent-button")
        XCTAssertTrue(app.otherElements["agent-steps"].waitForExistence(timeout: 30))
        sleep(2)
        snap(app, "ua433-ios-new-agent-\(theme)")
        type(app, "agent-editor-name", "UA433 new agent")
        dismissKeyboard(app)
        addStep(app, at: "start", "Memory")
        sleep(2)
        snap(app, "ua433-ios-new-agent-step-\(theme)")
        guard env["EDITOR_SAVE"] == "1" else { return }
        // A Conversation agent needs a step that writes the answer: the server says so.
        tap(app, "agent-editor-save")
        let error = app.descendants(matching: .any)["agent-editor-error"].firstMatch
        XCTAssertTrue(error.waitForExistence(timeout: 30))
        snap(app, "31-new-agent-refused")
        let memory = stepId(app, "Memory")
        addStep(app, at: memory, "LLM Loop")
        sleep(2)
        tap(app, "agent-editor-save")
        let status = element(app, "agent-editor-version")
        expectation(for: NSPredicate(format: "label BEGINSWITH 'v'"), evaluatedWith: status)
        waitForExpectations(timeout: 40)
        snap(app, "31-new-agent-saved")
    }

    /// The editor scrolled so its content sits under the header (the fade keeps it from reading
    /// through), for the LLM step's Tools and Instruction tabs and a For each step. The For each
    /// is a draft; the run's script discards it afterwards.
    @MainActor
    func test36HeaderScreens() throws {
        let theme = env["EDITOR_THEME"] ?? "light"
        let app = launch(try agent(), theme: theme)
        let id = stepId(app, "Agent")
        openStep(app, "Agent")
        for name in ["tools", "instruction"] {
            tab(app, id, name)
            toTop(app, element(app, "agent-steps-llm-\(id)-tab-\(name)"))
            snap(app, "ua433-ios-llm-\(name)-\(theme)")
        }
        tap(app, "agent-steps-toggle-\(id)")
        addStep(app, at: "start", "For each")
        let each = stepId(app, "For each")
        tap(app, "agent-steps-add-item-\(each)")
        pickMenu(app, "agent-steps-item-vendor-\(each)", "OpenAI")
        chooseModel(app, "agent-steps-item-model-\(each)", "gpt-5.4-nano")
        tap(app, "agent-steps-item-add-\(each)")
        tap(app, "agent-steps-blind-switch-\(each)")
        toTop(app, app.buttons["agent-steps-toggle-\(each)"])
        let line = app.descendants(matching: .any)["agent-steps-items-\(each)"].firstMatch
        if line.exists, line.frame.minY > 140 {
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.96, dy: 0.8))
            start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -(line.frame.minY - 100))), withVelocity: .slow, thenHoldForDuration: 0.3)
        }
        snap(app, "ua433-ios-for-each-\(theme)")
    }

    // MARK: History and discard

    @MainActor
    func test16HistoryAndDiscard() throws {
        let app = launch(try agent())
        type(app, "agent-editor-name", " draft")
        dismissKeyboard(app)
        let discard = element(app, "agent-draft-discard")
        XCTAssertTrue(discard.waitForExistence(timeout: 20))
        tap(app, "agent-draft-discard")
        tap(app, "agent-draft-discard-confirm")
        XCTAssertFalse(element(app, "agent-draft-discard").waitForExistence(timeout: 5))
        tap(app, "agent-editor-history")
        XCTAssertTrue(app.staticTexts["Versions"].waitForExistence(timeout: 20))
        sleep(3)
        snap(app, "16-history")
    }

    // MARK: Screenshots

    /// Each step type's settings, opened one at a time, as `ua433-ios-<type>-<theme>`.
    @MainActor
    private func screenshots(_ theme: String) throws {
        let app = launch(try agent(), theme: theme)
        snap(app, "ua433-ios-agent-\(theme)")
        let cards: [(name: String, shot: String, tabs: [String])] = [
            ("Memory", "memory", []),
            ("LLM Loop", "llm-answering", ["instruction", "prompt", "response", "rules"]),
            ("Agent", "llm", ["instruction", "tools", "response"]),
            ("Approval", "approval", []),
            ("Route", "route", []),
            ("For each", "for-each", []),
            ("Parallel", "parallel", []),
            ("Loop", "loop", []),
        ]
        for card in cards {
            let id = stepId(app, card.name)
            openStep(app, card.name)
            let header = app.buttons["agent-steps-toggle-\(id)"]
            if card.tabs.isEmpty {
                toTop(app, header)
                snap(app, "ua433-ios-\(card.shot)-\(theme)")
            } else {
                for name in card.tabs {
                    tab(app, id, name)
                    toTop(app, element(app, "agent-steps-llm-\(id)-tab-\(name)"))
                    snap(app, "ua433-ios-\(card.shot)-\(name)-\(theme)")
                }
            }
            tap(app, "agent-steps-toggle-\(id)")
        }
    }

    @MainActor
    func test17ScreenshotsLight() throws { try screenshots("light") }

    @MainActor
    func test18ScreenshotsDark() throws { try screenshots("dark") }

    /// A Coding agent step outside the Mac app: its summary and "Runs only in the Mac app".
    @MainActor
    func test19CodingStep() throws {
        let coding = env["EDITOR_CODING"] ?? ""
        try XCTSkipIf(coding.isEmpty, "Needs TEST_RUNNER_EDITOR_CODING")
        for theme in ["light", "dark"] {
            let app = launch(coding, theme: theme)
            let note = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "agent-steps-desktop-only-")).firstMatch
            XCTAssertTrue(note.waitForExistence(timeout: 20))
            snap(app, "ua433-ios-coding-\(theme)")
            app.terminate()
        }
        let system = env["EDITOR_SYSTEM"] ?? ""
        if !system.isEmpty {
            for theme in ["light", "dark"] {
                let app = launch(system, theme: theme)
                snap(app, "ua433-ios-system-readonly-\(theme)")
                app.terminate()
            }
        }
    }
}

extension XCUIElement {
    /// Whether the field is the one the keyboard types into.
    var hasKeyboardFocusNow: Bool { (value(forKey: "hasKeyboardFocus") as? Bool) ?? false }
}
