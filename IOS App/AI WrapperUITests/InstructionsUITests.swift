import XCTest

/// The Instructions page with parts, as the web's phone layout: the menu with counts, an
/// instruction's part boxes, the picker sheet, Make this a part from the selection menu, the
/// commit, the part page and the Library.
///
/// It runs on the app's `--mock-backend` fixtures, or against a fake backend when the run names
/// one (`TEST_RUNNER_FAKE_BACKEND=<base URL>` and `TEST_RUNNER_FAKE_JWT=<unsigned token>` on
/// xcodebuild, with the app built against that URL): a server that keeps what's written, which
/// the flows that commit need. It is reset before each test.
final class InstructionsUITests: XCTestCase {
    private var environment: [String: String] { ProcessInfo.processInfo.environment }
    private var fakeBackend: URL? { environment["FAKE_BACKEND"].flatMap(URL.init(string:)) }

    /// The instruction with a part box of yours following its latest and a Library part pinned.
    private var vcId: String { fakeBackend == nil ? "mock-instruction-vc" : "INS-vc" }
    private var citationsId: String { fakeBackend == nil ? "PRT-mock-cite" : "PRT-cite" }
    private var libraryPartId: String { fakeBackend == nil ? "PRT-mock-cite-or-say" : "PRT-cite-or-say" }
    /// A part of yours the instruction doesn't place yet.
    private var outputId: String { fakeBackend == nil ? "PRT-mock-output" : "PRT-output" }

    override func setUpWithError() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
    }

    // MARK: Harness

    @MainActor
    private func launch(_ arguments: [String], theme: String = "light") throws -> XCUIApplication {
        let app = XCUIApplication()
        var launch = ["--ui-testing", "-theme", theme] + arguments
        if let fakeBackend {
            let token = try XCTUnwrap(environment["FAKE_JWT"], "FAKE_JWT names the fake backend's token")
            try reset(fakeBackend)
            launch += ["-debugAccessToken", token]
        } else {
            launch.append("--mock-backend")
        }
        app.launchArguments = launch
        app.launch()
        return app
    }

    private func reset(_ backend: URL) throws {
        var request = URLRequest(url: backend.appendingPathComponent("api/v1/__fake/reset"))
        request.httpMethod = "POST"
        let done = expectation(description: "fake backend reset")
        var failure: Error?
        URLSession.shared.dataTask(with: request) { _, response, error in
            if let error { failure = error } else if (response as? HTTPURLResponse)?.statusCode != 200 { failure = URLError(.badServerResponse) }
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 10)
        if let failure { throw failure }
    }

    private func requireFakeBackend() throws {
        if fakeBackend == nil { throw XCTSkip("Committing needs a backend that keeps what's written: set TEST_RUNNER_FAKE_BACKEND") }
    }

    private func shot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id].firstMatch
    }

    /// Scrolls the page until `target` is on screen, below the header and above the pinned bar.
    private func reveal(_ target: XCUIElement, in app: XCUIApplication, attempts: Int = 8) {
        let screen = app.windows.firstMatch.frame
        for _ in 0..<attempts {
            if target.exists, target.frame.minY > screen.minY + 120, target.frame.maxY < screen.maxY - 140 { return }
            app.swipeUp(velocity: .slow)
        }
    }

    private static let themes = ["light", "dark"]

    // MARK: The list (UA-540)

    @MainActor
    func testTheMenuListsEveryInstructionWithItsCountsAndTheParts() throws {
        for theme in Self.themes {
            let app = try launch(["-route", "instructionsmenu"], theme: theme)
            let row = app.buttons["instruction-row-\(vcId)"]
            XCTAssertTrue(row.waitForExistence(timeout: 15))
            XCTAssertTrue(row.label.contains("44 chats"), row.label)
            XCTAssertTrue(app.buttons["parts-row-mine"].exists)
            XCTAssertTrue(app.buttons["parts-row-shared"].exists)
            XCTAssertTrue(app.buttons["parts-row-library"].label.contains("public"))
            shot(app, "list-with-counts-\(theme)")
            app.terminate()
        }
    }

    @MainActor
    func testAnInstructionShowsItsTwoPartBoxesWithTheirModes() throws {
        for theme in Self.themes {
            let app = try launch(["-instructionDetailId", vcId], theme: theme)
            let first = element(app, "part-box-0")
            XCTAssertTrue(first.waitForExistence(timeout: 15))
            reveal(first, in: app)
            XCTAssertTrue(element(app, "part-box-0-owner").label.contains("yours"))
            XCTAssertTrue(app.buttons["part-box-0-follow-latest"].isSelected)
            shot(app, "instruction-two-part-boxes-1-\(theme)")
            let second = element(app, "part-box-1")
            reveal(element(app, "part-box-1-pinned-note"), in: app)
            XCTAssertTrue(second.exists)
            XCTAssertTrue(element(app, "part-box-1-owner").label.contains("public"))
            XCTAssertTrue(app.buttons["part-box-1-pin-version"].isSelected)
            XCTAssertTrue(element(app, "part-box-1-pinned-note").exists)
            shot(app, "instruction-two-part-boxes-2-\(theme)")
            reveal(element(app, "instruction-dock-rows"), in: app)
            XCTAssertTrue(app.buttons["detail-row-usage"].exists)
            shot(app, "instruction-rows-\(theme)")
            app.terminate()
        }
    }

    // MARK: The editor (UA-541)

    @MainActor
    func testAddAPartOpensThePickerSheetAndALibraryPartGoesInPinned() throws {
        for theme in Self.themes {
            let app = try launch(["-instructionDetailId", vcId], theme: theme)
            let add = app.buttons["instruction-sheet-add-part"]
            XCTAssertTrue(add.waitForExistence(timeout: 15))
            reveal(add, in: app, attempts: 12)
            add.tap()
            let libraryItem = app.buttons["part-picker-item-\(libraryPartId)"]
            XCTAssertTrue(libraryItem.waitForExistence(timeout: 10))
            XCTAssertTrue(app.buttons["part-picker-item-\(citationsId)"].exists)
            XCTAssertTrue(app.buttons["part-picker-browse"].exists)
            shot(app, "editor-picker-sheet-\(theme)")
            libraryItem.tap()
            let placed = element(app, "part-box-2-pinned-note")
            XCTAssertTrue(placed.waitForExistence(timeout: 10))
            XCTAssertTrue(placed.label.contains("Pinned to v1") || app.staticTexts["Pinned to v1"].exists)
            reveal(element(app, "part-box-2"), in: app)
            shot(app, "editor-library-part-placed-\(theme)")
            app.terminate()
        }
    }

    @MainActor
    func testASlashAtTheStartOfAWordOpensThePicker() throws {
        let app = try launch(["-instructionDetailId", vcId])
        let text = app.textViews["instruction-sheet-text-0"]
        XCTAssertTrue(text.waitForExistence(timeout: 15))
        let slashes = { (text.value as? String ?? "").filter { $0 == "/" }.count }
        let before = slashes()
        text.tap()
        text.typeText(" /")
        XCTAssertTrue(app.buttons["part-picker-new"].waitForExistence(timeout: 10))
        app.buttons["part-picker-item-\(outputId)"].tap()
        XCTAssertTrue(element(app, "part-box-2").waitForExistence(timeout: 5))
        XCTAssertEqual(slashes(), before, "the typed / goes when a part is picked")
    }

    @MainActor
    func testMakeThisAPartIsInTheSelectionMenu() throws {
        for theme in Self.themes {
            let app = try launch(["-instructionDetailId", vcId], theme: theme)
            let text = app.textViews["instruction-sheet-text-0"]
            XCTAssertTrue(text.waitForExistence(timeout: 15))
            // Three taps take the paragraph under the finger: the first line, "Your profession -".
            text.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.05)).tap()
            text.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.05)).doubleTap()
            let make = app.menuItems["Make this a part"].exists ? app.menuItems["Make this a part"] : app.buttons["Make this a part"]
            XCTAssertTrue(make.waitForExistence(timeout: 5))
            shot(app, "editor-make-part-menu-\(theme)")
            make.tap()
            let name = app.textFields["part-box-0-name-input"]
            XCTAssertTrue(name.waitForExistence(timeout: 10))
            shot(app, "editor-part-made-\(theme)")
            app.terminate()
        }
    }

    @MainActor
    func testCommitMakesTheNextVersion() throws {
        try requireFakeBackend()
        for theme in Self.themes {
            let app = try launch(["-instructionDetailId", "INS-gpa"], theme: theme)
            let text = app.textViews["instruction-sheet-text-0"]
            XCTAssertTrue(text.waitForExistence(timeout: 15))
            text.tap()
            text.typeText("\n3. You answer in plain words.")
            XCTAssertTrue(app.staticTexts["Draft saved"].waitForExistence(timeout: 10))
            let message = app.textFields["instruction-draft-message"]
            reveal(message, in: app, attempts: 10)
            message.tap()
            message.typeText("Plain words")
            shot(app, "editor-commit-\(theme)")
            app.buttons["instruction-draft-commit"].tap()
            XCTAssertTrue(app.staticTexts["Committed as v3"].waitForExistence(timeout: 10))
            shot(app, "editor-committed-\(theme)")
            app.terminate()
        }
    }

    @MainActor
    func testANewInstructionStartsAsADraftAndCommitsAsV1() throws {
        try requireFakeBackend()
        let app = try launch(["-route", "instructionsmenu"])
        let new = app.buttons["New instruction"]
        XCTAssertTrue(new.waitForExistence(timeout: 15))
        new.tap()
        let title = app.textFields["instruction-sheet-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        title.tap()
        title.typeText("Seed Pitch Critic")
        let text = app.textViews["instruction-sheet-text-0"]
        text.tap()
        text.typeText("You review seed decks.")
        XCTAssertTrue(app.staticTexts["Draft saved"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Draft · not committed yet"].exists)
        app.buttons["instruction-draft-commit"].tap()
        XCTAssertTrue(app.staticTexts["Committed as v1"].waitForExistence(timeout: 10))
        shot(app, "editor-new-committed")
    }
}
