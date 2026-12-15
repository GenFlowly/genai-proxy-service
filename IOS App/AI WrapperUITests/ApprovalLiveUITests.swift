import XCTest

/// Approvals against the local stack: real runs that pause, answered in the composer's place.
/// Skipped unless the run passes a dev access token as `TEST_RUNNER_APPR_TOKEN`; each test picks
/// its agent on the device and is skipped without it: `TEST_RUNNER_APPR_EMAIL_AGENT` (Draft →
/// Approval → Send),
/// `TEST_RUNNER_APPR_SEARCH_AGENT` (web search flagged "Ask before using") and
/// `TEST_RUNNER_APPR_ASK_AGENT` (a Human check, then a step with `ask_user`) and
/// `TEST_RUNNER_APPR_TOOLS_AGENT` (web search and the `echo_check` HTTP tool, both flagged).
/// Screenshots go to `TEST_RUNNER_APPR_OUT` when it is set.
///
/// Two tests need the stack set up for them and are skipped otherwise:
/// `testNoReplyInTimeIsNotApproved` (`TEST_RUNNER_APPR_NO_REPLY=1`, with the retrieval server's
/// `RUN_RESUME_TIMEOUT_SEC` short), and `testARestartWhileWaiting` (`TEST_RUNNER_APPR_RESTART`
/// is `ask`, then, after the retrieval server is restarted, `answer` with the chat's id in
/// `TEST_RUNNER_APPR_CONVERSATION`).
final class ApprovalLiveUITests: XCTestCase {

    private var token: String { ProcessInfo.processInfo.environment["APPR_TOKEN"] ?? "" }
    private var outDir: String? { ProcessInfo.processInfo.environment["APPR_OUT"] }
    private var agentId = ""

    override func setUpWithError() throws {
        continueAfterFailure = false
        try XCTSkipIf(token.isEmpty, "Needs TEST_RUNNER_APPR_TOKEN and the local stack")
        XCUIDevice.shared.orientation = .portrait
    }

    /// Picks the agent named by `envKey` on the device (the device's pick wins over the account's).
    private func useAgent(_ envKey: String) throws {
        agentId = ProcessInfo.processInfo.environment[envKey] ?? ""
        try XCTSkipIf(agentId.isEmpty, "Needs TEST_RUNNER_\(envKey)")
    }

    @MainActor
    private func launch(conversationId: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-debugAccessToken", token, "-debugSelectedAgentId", agentId, "--ui-testing"]
        if let conversationId { app.launchArguments += ["-conversationId", conversationId] }
        app.launch()
        return app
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
    private func openChat(_ app: XCUIApplication) {
        let chat = app.buttons["Chat"].exists ? app.buttons["Chat"] : app.staticTexts["Chat"]
        XCTAssertTrue(chat.waitForExistence(timeout: 30))
        chat.tap()
    }

    /// Starts a new chat from the chat list, so a request still waiting in an earlier chat
    /// doesn't take this test's composer.
    @MainActor
    private func openNewChat(_ app: XCUIApplication) {
        openChat(app)
        let newChat = app.buttons["New Chat"]
        if !newChat.waitForExistence(timeout: 5) {
            app.buttons["Menu"].tap()
            XCTAssertTrue(newChat.waitForExistence(timeout: 10))
        }
        newChat.tap()
    }

    /// Comes back to the newest chat, as a person would: from the chat list when it shows,
    /// otherwise the app has reopened the chat left open, which is that one.
    @MainActor
    private func openNewestChat(_ app: XCUIApplication) {
        openChat(app)
        if app.buttons["New Chat"].waitForExistence(timeout: 5) {
            app.staticTexts["Untitled conversation"].firstMatch.tap()
        }
    }

    /// Sends the prompt once the turn before has finished (Send stays disabled while a reply
    /// is still being written), typed exactly once.
    @MainActor
    private func send(_ app: XCUIApplication, _ prompt: String) {
        let composer = app.textViews["composer-text"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        let focused = NSPredicate(format: "hasKeyboardFocus == true")
        for _ in 0..<4 where !focused.evaluate(with: composer) {
            composer.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            _ = XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: focused, object: composer)], timeout: 3)
        }
        XCTAssertTrue(focused.evaluate(with: composer), "the composer has the keyboard")
        for _ in 0..<2 where (composer.value as? String) != prompt {
            // An unsent draft is kept per chat (a new chat brings back the last one), so clear it.
            if !((composer.value as? String) ?? "").isEmpty {
                composer.press(forDuration: 1.2)
                let selectAll = app.menuItems["Select All"]
                if selectAll.waitForExistence(timeout: 5) {
                    selectAll.tap()
                    app.typeText(XCUIKeyboardKey.delete.rawValue)
                }
            }
            app.typeText(prompt)
        }
        XCTAssertEqual(composer.value as? String, prompt)
        let generate = app.buttons["Generate"]
        expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: generate)
        waitForExpectations(timeout: 180)
        generate.tap()
    }

    /// The request in the composer's place, whichever way it asks: decide, write a note, or reply.
    private func dock(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier IN %@", ["run-request", "run-request-note", "run-request-reply"]))
            .firstMatch
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id].firstMatch
    }

    private let prompt = "Draft a short email to Sam Patel at Cedar Fence Co. asking to move the fence-painting quote visit from Tuesday to Thursday this week. Keep it friendly."

    /// The request's model and its round or call, e.g. "OpenAI · Round 2 of 3".
    private func waitingMeta(_ app: XCUIApplication) -> String {
        let meta = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", ".*(Round|Call) [0-9]+ of [0-9]+.*")).firstMatch
        return meta.exists ? meta.label : ""
    }

    private var env: [String: String] { ProcessInfo.processInfo.environment }

    /// Answers the turn's requests one at a time as each takes the composer's place, until none
    /// comes for a while; then the composer is back. Returns how many were answered.
    @MainActor
    @discardableResult
    private func answer(
        _ app: XCUIApplication, _ step: String, upTo limit: Int = 6,
        _ answer: (XCUIApplication, Int, String) -> Void
    ) -> Int {
        var asked = 0
        let dock = self.dock(app)
        while asked < limit, dock.waitForExistence(timeout: asked == 0 ? 180 : 60) {
            asked += 1
            XCTAssertFalse(app.textViews["composer-text"].exists, "never two inputs on screen")
            snap(app, "\(step)-\(asked)")
            answer(app, asked, waitingMeta(app))
            // The next request is a fresh dock, not the one just answered.
            _ = dock.waitForNonExistence(timeout: 30)
        }
        XCTAssertGreaterThan(asked, 0)
        XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 30), "the composer is back")
        return asked
    }

    @MainActor
    private func dockText(_ app: XCUIApplication) -> String {
        dock(app).staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " ")
    }

    /// Both models' runs pause on the agent's Approval step (its steps run on gpt-5.4-nano).
    /// Turn 1: OpenAI asks for changes once, then everything is approved. Turn 2: rejected.
    /// Turn 3: stopped while it waits.
    @MainActor
    func testApprovalInTheComposersPlace() throws {
        try useAgent("APPR_EMAIL_AGENT")
        let app = launch()
        openNewChat(app)

        send(app, prompt)
        var changed = false
        XCTAssertEqual(answer(app, "1") { app, _, meta in
            if !changed, meta.contains("OpenAI"), meta.contains("Round 1") {
                changed = true
                self.element(app, "run-request-changes").tap()
                let note = self.element(app, "run-request-text")
                XCTAssertTrue(note.waitForExistence(timeout: 10))
                note.typeText("Suggest 10am on Thursday, and make it a bit shorter.")
                self.snap(app, "1-note")
                self.element(app, "run-request-send").tap()
            } else {
                self.element(app, "run-request-approve").tap()
            }
        }, 3)
        XCTAssertTrue(changed)
        XCTAssertTrue(element(app, "approval-decision").waitForExistence(timeout: 30))
        snap(app, "1-done")

        send(app, prompt)
        XCTAssertEqual(answer(app, "2") { app, _, _ in self.element(app, "run-request-reject").tap() }, 2)
        snap(app, "2-done")

        send(app, prompt)
        XCTAssertEqual(answer(app, "3") { app, _, _ in self.element(app, "run-request-stop").tap() }, 2)
        XCTAssertFalse(dock(app).exists)
        snap(app, "3-done")
    }

    /// A web search flagged "Ask before using" asks with its exact arguments; the first call is
    /// sent back with a note, the rest are approved.
    @MainActor
    func testAFlaggedSearchAsksInTheComposersPlace() throws {
        try useAgent("APPR_SEARCH_AGENT")
        let app = launch()
        openNewChat(app)
        send(app, "What does a gallon of exterior solid-color stain cost at Home Depot right now? Search once.")
        answer(app, "search") { app, asked, _ in
            XCTAssertTrue(self.element(app, "run-request-tool-call").exists, "the call and its arguments are shown")
            XCTAssertTrue(self.element(app, "run-request-arg-query").exists)
            if asked == 1 {
                self.element(app, "run-request-changes").tap()
                let note = self.element(app, "run-request-text")
                XCTAssertTrue(note.waitForExistence(timeout: 10))
                note.typeText("Search homedepot.com only.")
                self.element(app, "run-request-send").tap()
            } else {
                self.element(app, "run-request-approve").tap()
            }
        }
        snap(app, "search-done")
    }

    /// A Human check and then an `ask_user` question are each answered with a reply typed where
    /// the composer was.
    @MainActor
    func testQuestionsAreAnsweredInTheComposersPlace() throws {
        try useAgent("APPR_ASK_AGENT")
        let app = launch()
        openNewChat(app)
        send(app, "Roughly what will it cost to stain my fence?")
        answer(app, "ask", upTo: 8) { app, _, _ in
            let question = self.dockText(app)
            XCTAssertFalse(self.element(app, "run-request-approve").exists, "a question has no Approve")
            let reply = self.element(app, "run-request-text")
            XCTAssertTrue(reply.waitForExistence(timeout: 10))
            reply.tap()
            reply.typeText(question.localizedCaseInsensitiveContains("ZIP")
                ? "98103" : "It is a 10 m wooden fence, already sanded.")
            self.element(app, "run-request-send").tap()
        }
        snap(app, "ask-done")
    }

    /// Leaving the app while a run waits and opening the chat again brings the request back.
    @MainActor
    func testReopeningTheChatBringsTheRequestBack() throws {
        try useAgent("APPR_EMAIL_AGENT")
        var app = launch()
        openNewChat(app)
        send(app, prompt)
        XCTAssertTrue(dock(app).waitForExistence(timeout: 180))
        snap(app, "reopen-1-before")
        app.terminate()

        app = launch()
        openNewestChat(app)
        XCTAssertTrue(dock(app).waitForExistence(timeout: 60), "the request is back")
        XCTAssertFalse(app.textViews["composer-text"].exists)
        snap(app, "reopen-2-after")
        answer(app, "reopen") { app, _, _ in self.element(app, "run-request-reject").tap() }
    }

    /// The last round offers no changes: OpenAI's draft is sent back twice, and on round 3 only
    /// Approve and Reject are offered. xAI's is rejected.
    @MainActor
    func testTheLastRoundOffersOnlyApproveAndReject() throws {
        try useAgent("APPR_EMAIL_AGENT")
        let app = launch()
        openNewChat(app)
        send(app, prompt)
        var lastRoundSeen = false
        answer(app, "limit") { app, _, meta in
            guard meta.contains("OpenAI") else {
                self.element(app, "run-request-reject").tap()
                return
            }
            if meta.contains("Round 3 of 3") {
                lastRoundSeen = true
                XCTAssertFalse(self.element(app, "run-request-changes").exists, "no changes on the last round")
                XCTAssertTrue(self.element(app, "run-request-approve").exists)
                XCTAssertTrue(self.element(app, "run-request-reject").exists)
                self.snap(app, "limit-last-round")
                self.element(app, "run-request-approve").tap()
            } else {
                self.element(app, "run-request-changes").tap()
                let note = self.element(app, "run-request-text")
                XCTAssertTrue(note.waitForExistence(timeout: 10))
                note.typeText("Shorter, please.")
                self.element(app, "run-request-send").tap()
            }
        }
        XCTAssertTrue(lastRoundSeen)
        snap(app, "limit-done")
    }

    /// A flagged call that's rejected never runs, and the turn finishes.
    @MainActor
    func testAToolCallCanBeRejected() throws {
        try useAgent("APPR_SEARCH_AGENT")
        let app = launch()
        openNewChat(app)
        send(app, "What does a gallon of exterior solid-color stain cost at Home Depot right now? Search once.")
        answer(app, "toolreject") { app, _, _ in
            XCTAssertTrue(self.element(app, "run-request-tool-call").exists)
            self.element(app, "run-request-reject").tap()
        }
        snap(app, "toolreject-done")
    }

    /// Two flagged calls to the HTTP tool in one step are asked one at a time, "Call 1 of 2"
    /// then "Call 2 of 2", and the answer uses both results.
    @MainActor
    func testTwoFlaggedCallsAreAskedOneAtATime() throws {
        try useAgent("APPR_TOOLS_AGENT")
        let app = launch()
        openNewChat(app)
        send(app, "Call the echo_check tool twice in the same step, in parallel: once with the word alpha and once with the word beta. Then tell me both echoed words.")
        var metas: [String] = []
        answer(app, "twocalls", upTo: 8) { app, _, meta in
            metas.append(meta)
            XCTAssertTrue(self.element(app, "run-request-arg-word").exists, "the call's argument is shown")
            self.element(app, "run-request-approve").tap()
        }
        XCTAssertTrue(metas.contains { $0.contains("Call 1 of 2") }, "\(metas)")
        XCTAssertTrue(metas.contains { $0.contains("Call 2 of 2") }, "\(metas)")
        let reply = app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", "beta")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 60), "the answer uses the calls' results")
        snap(app, "twocalls-done")
    }

    /// With no answer before the run's time limit, the Approval isn't approved and the composer
    /// comes back on its own.
    @MainActor
    func testNoReplyInTimeIsNotApproved() throws {
        try XCTSkipIf(env["APPR_NO_REPLY"] != "1", "Needs TEST_RUNNER_APPR_NO_REPLY=1 and a short RUN_RESUME_TIMEOUT_SEC")
        try useAgent("APPR_EMAIL_AGENT")
        let app = launch()
        openNewChat(app)
        send(app, prompt)
        XCTAssertTrue(dock(app).waitForExistence(timeout: 180))
        snap(app, "noreply-1-waiting")
        XCTAssertTrue(dock(app).waitForNonExistence(timeout: 180), "the requests go away without an answer")
        XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 30))
        let decision = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "No reply in time")).firstMatch
        XCTAssertTrue(decision.waitForExistence(timeout: 30), "the card says no reply came")
        snap(app, "noreply-2-done")
    }

    /// Step `ask` leaves a request waiting; after the retrieval server restarts, step `answer`
    /// opens that chat (by id: other sessions on the account make "the newest chat" unreliable),
    /// finds the request again and approves it.
    @MainActor
    func testARestartWhileWaiting() throws {
        let step = env["APPR_RESTART"] ?? ""
        try XCTSkipIf(step != "ask" && step != "answer", "Needs TEST_RUNNER_APPR_RESTART=ask or answer")
        try useAgent("APPR_EMAIL_AGENT")
        let conversationId = env["APPR_CONVERSATION"] ?? ""
        try XCTSkipIf(step == "answer" && conversationId.isEmpty, "Needs TEST_RUNNER_APPR_CONVERSATION")
        let app = launch(conversationId: step == "answer" ? conversationId : nil)
        if step == "ask" {
            openNewChat(app)
            send(app, prompt)
            XCTAssertTrue(dock(app).waitForExistence(timeout: 180))
            snap(app, "restart-1-waiting")
            return
        }
        XCTAssertTrue(dock(app).waitForExistence(timeout: 120), "the request is back after the restart")
        snap(app, "restart-2-back")
        answer(app, "restart") { app, _, _ in self.element(app, "run-request-approve").tap() }
        snap(app, "restart-3-done")
    }
}
