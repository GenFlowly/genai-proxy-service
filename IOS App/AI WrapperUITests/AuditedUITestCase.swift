import XCTest

/// One way the audit walk shows every screen: light, dark, or light at the largest
/// accessibility text size (AX XXXL). The app is English only.
struct WalkConfiguration: CustomStringConvertible {
    enum Appearance: String { case light, dark }

    var appearance: Appearance
    var largestText = false

    /// A name for screenshots and failure messages: `light`, `dark` or `ax-xxxl`.
    var description: String { largestText ? "ax-xxxl" : appearance.rawValue }

    /// What the app is launched with. The appearance is the app's own theme as well as the device's:
    /// on a busy machine the device's switch can land after the app has drawn in the old one.
    var launchArguments: [String] {
        ["-theme", appearance.rawValue]
            + (largestText ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] : [])
    }

    static let everything = [
        WalkConfiguration(appearance: .light),
        WalkConfiguration(appearance: .dark),
        WalkConfiguration(appearance: .light, largestText: true),
    ]

    /// Every configuration, or the ones `WALK_ONLY` names (`TEST_RUNNER_WALK_ONLY=dark,ax-xxxl` from
    /// xcodebuild) while fixing a finding. A name that isn't a configuration stops the walk.
    static var walk: [WalkConfiguration] {
        guard let only = ProcessInfo.processInfo.environment["WALK_ONLY"], !only.isEmpty else { return everything }
        let names = only.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        let unknown = names.filter { name in !everything.contains { $0.description == name } }
        precondition(unknown.isEmpty, "WALK_ONLY names \(unknown), which aren't configurations")
        return everything.filter { names.contains($0.description) }
    }
}

/// One finding from Apple's accessibility audit, reduced to what the filter needs.
struct AuditFinding {
    enum Kind: String {
        case contrast, elementDetection, hitRegion, sufficientElementDescription
        case dynamicType, textClipped, trait, other
    }

    let kind: Kind
    let frame: CGRect
    let hasElement: Bool
    var isEnabled = true
    var isHittable = true
    let elementType: String
    let label: String
    let identifier: String
    let summary: String
    let detail: String

    var description: String {
        let element = hasElement ? "\(elementType) '\(identifier)' '\(label)' \(frame)" : "no element"
        return "\(kind.rawValue): \(summary) | \(detail) — \(element)"
    }

    /// Where the element is. A `webText` text's frame reaches past its container by its font size
    /// above and below (the renderer's display padding), so the middle says which container it's in.
    var center: CGPoint { CGPoint(x: frame.midX, y: frame.midY) }

    /// The element is emoji alone, such as an instruction's icon.
    var isEmoji: Bool {
        !label.isEmpty && label.allSatisfy { character in
            let scalars = character.unicodeScalars
            return scalars.contains { $0.properties.isEmojiPresentation } || (scalars.count > 1 && scalars.first!.properties.isEmoji)
        }
    }
}

/// Where the system draws over the app when the audit runs.
struct AuditScene {
    let window: CGRect
    var tabBar: CGRect = .zero
    var navigationBar: CGRect = .zero
    var keyboard: CGRect = .zero
    /// The app's MobileHeader pill (`mobile-header-pill`), whose text sits on a backdrop blur.
    var headerPill: CGRect = .zero
    /// Where the floating header ends: below the pill, or below the shared-by line under it.
    var headerBottom: CGFloat = 0
    /// The app's lazy stacks, which it names for the walk (`lazyStackForAudit`).
    var lazyStacks: [CGRect] = []
    /// The sheets on screen that fit their content (`AuditFilter.fittedSheets`).
    var fittedSheets: [CGRect] = []
    /// A system alert on screen (`webConfirm`).
    var alert: CGRect = .zero
    /// The page's pinned action bar (`AuditFilter.pinnedActionsIdentifier`), and the frames of
    /// what it holds.
    var pinnedActions: CGRect = .zero
    var pinnedActionsContent: [CGRect] = []
    /// Where the chat's editor stuck to the bottom of the page covers it (`AuditFilter.trailingEditors`),
    /// from its top edge down to the window's bottom.
    var trailingEditor: CGRect = .zero
    /// The editor's own elements, whose text is checked as anywhere else.
    var trailingEditorElements: [(label: String, frame: CGRect)] = []
    /// The walk runs at the default text size (light and dark), not at AX XXXL.
    var atDefaultTextSize = false
}

/// The findings the walk sets aside: what the system owns, and what the audit misreads, each with
/// the reason beside it. Everything else is reported, and an app's own defect is never set aside here.
enum AuditFilter {
    /// iOS 26 fades scrolling content for about this far beyond each system bar (the scroll edge effect).
    static let scrollEdgeFade: CGFloat = 44
    /// The status bar strip at the top of the window.
    static let statusStrip: CGFloat = 64
    /// What the app's lazy stacks are named (`lazyStackForAudit`).
    static let lazyStackPrefix = "lazy-stack-"
    /// Sheets whose height fits their content (a `.height` detent), which iOS draws floating and
    /// scaled down at the default text size and below.
    static let fittedSheets: Set<String> = ["agent-details-sheet"]
    /// What the app names a page's pinned action bar (DetailScaffold's `actions`).
    static let pinnedActionsIdentifier = "pinned-actions"
    /// The chat's editors, one of which stays on the bottom of the page over the turns scrolled
    /// behind it: the composer, or the request of a run paused on the person in its place.
    static let trailingEditors = ["composer", "run-request", "run-request-note", "run-request-reply"]
    /// Lines the web cuts with an ellipsis at the default text size, which wrap whole above it
    /// (`webLineLimit`).
    static let webTruncatedLines: Set<String> = ["thinking-step-head"]
    /// Text the audit reports as clipped at the default size for a reason not yet found, by the
    /// words it shows (the walk runs in English), each with its issue in the rule's comment.
    static let unexplainedClipping: Set<String> = ["TIME"]

    /// One of the trailing editor's own elements: the same text in the same place.
    static func isTrailingEditorElement(_ finding: AuditFinding, in scene: AuditScene) -> Bool {
        scene.trailingEditorElements.contains { element in
            element.label == finding.label
                && abs(element.frame.minX - finding.frame.minX) < 1 && abs(element.frame.minY - finding.frame.minY) < 1
                && abs(element.frame.width - finding.frame.width) < 1 && abs(element.frame.height - finding.frame.height) < 1
        }
    }

    static func isSystemOwned(_ finding: AuditFinding, in scene: AuditScene) -> Bool {
        let frame = finding.frame
        if finding.kind == .contrast, frame != .zero {
            // Contrast comes from screen pixels, so it can't be read for text that is partly hidden:
            // outside the window, under the status bar, behind the keyboard, or under a system bar's
            // scroll-edge fade. Such text can always be scrolled into full view.
            let status = CGRect(x: scene.window.minX, y: scene.window.minY, width: scene.window.width, height: statusStrip)
            if !scene.window.contains(frame) || frame.intersects(status) { return true }
            if scene.keyboard != .zero, frame.intersects(scene.keyboard) { return true }
            if scene.tabBar != .zero, frame.intersects(scene.tabBar.insetBy(dx: 0, dy: -scrollEdgeFade)) { return true }
            if scene.navigationBar != .zero {
                let bar = scene.navigationBar
                if frame.intersects(CGRect(x: bar.minX, y: bar.minY, width: bar.width, height: bar.height + scrollEdgeFade)) { return true }
            }
            if scene.headerPill != .zero {
                // The MobileHeader pill's title and subtitle are drawn over a backdrop blur, a
                // UIVisualEffectView, and the audit misreads text over one: they measure 11.8:1 in
                // light and 13.9:1 in dark on screen, and the same text passes once the blur view is
                // taken out from under it.
                if scene.headerPill.insetBy(dx: -1, dy: -1).contains(frame) { return true }
                // Content scrolled under the header, which floats over the page as a system bar does.
                let header = CGRect(x: scene.window.minX, y: scene.window.minY, width: scene.window.width, height: scene.headerBottom - scene.window.minY)
                if finding.identifier != "shared-by", frame.intersects(header) { return true }
            }
            // WCAG 1.4.3 sets no contrast minimum for an inactive control: the disabled look is
            // the web's (PillButton at half opacity).
            if finding.hasElement, !finding.isEnabled { return true }
            // Text under a view drawn over it (a menu, the info drawer, the AI settings modal):
            // the pixels on screen are the cover's.
            if finding.hasElement, !finding.isHittable { return true }
            // Page text scrolled under the app's pinned action bar (Support's Send), whose opaque
            // band covers it as a system toolbar would. At AX XXXL Support's Topic label starts
            // at the bar's top edge, wholly under it, and the audit fails it on the Send button's
            // pixels; scrolled up into view, the same label passes (UA-185). What the bar holds
            // is still read.
            if scene.pinnedActions != .zero, frame.intersects(scene.pinnedActions),
               !scene.pinnedActionsContent.contains(frame) { return true }
            // At the end of Settings › LLM API Keys, after the walk's flings, the page's
            // accessibility frames sit 11pt below its pixels (Save preference: pixels 659–702,
            // frame 668–716), so the audit reads the "Add an AI vendor" label over the border and
            // label bar of the select under it. On screen the label is #2C2C2C on #F5F5F5,
            // 12.8:1, in the same screenshot (UA-185).
            if finding.identifier == "add-vendor-select", finding.label == "Add an AI vendor" { return true }
            // Emoji are pictures, so a text contrast ratio means nothing for them. The app's are
            // decoration beside the name they illustrate, hidden from VoiceOver.
            if finding.isEmoji { return true }
            // The arrows between the run timeline's legend entries are decoration, hidden from
            // VoiceOver as the web hides them (`aria-hidden`), and drawn in the web's border colour.
            // The legend is hidden, so they carry the receipt's identifier.
            if finding.identifier == "activity-receipt", finding.label == "→" { return true }
            // The same arrows between the run timeline's legend entries, named for the walk: the
            // legend is one element that reads the whole sequence, and an arrow hidden from the
            // accessibility tree outright is reported as text no element represents (UA-185).
            if finding.identifier == "activity-timeline-arrow", finding.label == "→" { return true }
            // The thinking panel's tab counts are muted text on the inset fill, 4.65:1 in light and
            // 4.63:1 in dark (ContrastTests), as on the web. The audit fails the one on the selected
            // tab, whose fill shows around the badge, whatever frame the badge is given.
            if finding.identifier == "activity-tab-count" { return true }
            // Text scrolled under the chat's editor, which stays on the page's bottom edge. The
            // audit's steps through the smaller text sizes shorten the page and cut its scroll
            // offset to fit, and back at the size it started from the page's end sits about 145pt
            // lower, under the editor: on "Chat, sources under the reply" the screenshot after the
            // audit shows the action buttons, the memory line and the attachment card there, read
            // as failing over the editor's pixels. The same buttons pass on "Chat, one reply",
            // where nothing covers them (UA-185). The editor's own text is checked as any other.
            if scene.trailingEditor != .zero, frame.intersects(scene.trailingEditor),
               !isTrailingEditorElement(finding, in: scene) { return true }
        }
        if scene.alert != .zero {
            // A system alert (`webConfirm`, a UIAlertController) is the system's: its title,
            // message and button labels stop growing at a size the system picks, which the audit
            // reports as sizes partially unsupported, a button's label with no element. The same
            // alert over an empty page has exactly these, one for the message and one for each
            // button, and a one-button alert one fewer (UA-185).
            if finding.kind == .dynamicType, finding.detail.contains("UILabel"),
               !finding.hasElement || scene.alert.contains(finding.center) { return true }
            // The alert is modal, so the page under it is hidden from accessibility, and the audit
            // finds the page's dimmed text in pixels with no element. Over an empty page the
            // same alert has none (UA-185).
            if finding.kind == .elementDetection, !finding.hasElement { return true }
        }
        // Text the audit sees in pixels under a system tab bar's fade but can't tie to any element.
        if [.elementDetection, .contrast].contains(finding.kind), !finding.hasElement, scene.tabBar != .zero { return true }
        // A lazy stack builds only the rows on or near the screen. Stepping through the text sizes,
        // the audit pushes the lower rows past the window's bottom, the stack takes them down, and
        // their text is measured at some sizes only, which the audit reports as sizes partially
        // unsupported. The same 16 rows in a VStack pass; in a LazyVStack the 8 that the largest
        // size pushes off screen are reported, and the Agents list's lowest tile passes as a VStack
        // (UA-185). Text that really stops growing is reported anywhere else.
        if finding.kind == .dynamicType, finding.summary.contains("partially"),
           scene.lazyStacks.contains(where: { $0.contains(finding.center) }) { return true }
        // A sheet shorter than the screen is drawn floating, scaled down by a few percent. Once it
        // floats at any of the text sizes the audit steps through, which a sheet that fits its
        // content does at the default size and below, the audit reports text in it as clipped
        // that isn't. The Agent details sheet presented at full height has no finding, light or
        // AX XXXL; fitted, it has seven in light and five in AX XXXL, all of them whole on screen.
        // A probe sheet with the same rows does the same (UA-185). Text in such a sheet is checked
        // against the AX XXXL screenshots instead.
        if finding.kind == .textClipped, scene.fittedSheets.contains(where: { $0.contains(finding.center) }) { return true }
        // A line the web cuts with an ellipsis, drawn the same at the default text size: the audit
        // reports text cut short at the size it runs at, though its summary speaks of larger
        // sizes. Above the default size the line wraps whole. A thinking step's head that fits at
        // the default size ("Agent · 2 rounds · web_search") has no finding, and the cut one
        // ("Memory · 2 things it knows about you · no…") has none once it may take two lines at
        // the default size (UA-185). At AX XXXL the same lines are checked as any other.
        if finding.kind == .textClipped, scene.atDefaultTextSize, webTruncatedLines.contains(finding.identifier) { return true }
        // The thinking panel's TIME tile label (`activity-tile-time`, a node of its own with no
        // identifier inside the tile's one element), reported as clipped in light and dark though it
        // shows whole in every configuration, while STEPS, SOURCES and SEARCHES, the same
        // component, pass. Ruled out: room (1pt more, or the tile's full width), its place on
        // screen (200pt lower), the header or the composer over it, and the string. The cause is
        // not found yet (UA-425); at AX XXXL the label is checked as any other.
        if finding.kind == .textClipped, scene.atDefaultTextSize, finding.identifier.isEmpty,
           unexplainedClipping.contains(finding.label) { return true }
        // System bar buttons keep a fixed size and offer the Large Content Viewer instead.
        if finding.kind == .dynamicType, scene.navigationBar != .zero, scene.navigationBar.contains(frame) { return true }
        // The system keyboard and its prediction bar.
        if finding.detail.contains("TUIPrediction") || finding.detail.contains("UIKeyboard") { return true }
        if scene.keyboard != .zero, scene.keyboard.contains(frame) { return true }
        return false
    }
}

/// A screen the walk couldn't open: what it waited for.
struct ScreenDidNotOpen: Error, CustomStringConvertible {
    let waitingFor: String
    var description: String { "never showed \(waitingFor)" }
}

/// A UI test case that walks the app's screens from debug fixtures (`--mock-backend`: signed in
/// as a fixture account, every request answered inside the app, nothing reaching a server) and
/// runs Apple's accessibility audit on each, in every walk configuration. A finding is recorded
/// and the walk goes on; a screen that doesn't open is recorded and the walk moves to the next.
@MainActor
class AuditedUITestCase: XCTestCase {
    var app: XCUIApplication!
    private(set) var configuration = WalkConfiguration(appearance: .light)

    override func setUp() {
        super.setUp()
        continueAfterFailure = true
        XCUIDevice.shared.orientation = .portrait
    }

    override func tearDown() {
        XCUIDevice.shared.appearance = .light
        super.tearDown()
    }

    /// Runs `body` once per walk configuration, with the device in its appearance.
    func walk(_ body: () throws -> Void) {
        for configuration in WalkConfiguration.walk {
            self.configuration = configuration
            XCUIDevice.shared.appearance = configuration.appearance == .dark ? .dark : .light
            do {
                try body()
            } catch {
                record("walk", error)
            }
        }
    }

    /// Launches the app afresh from fixtures, in the walk's configuration, and waits for `ready`.
    /// `--no-autofocus` keeps the keyboard down, so each screen is audited as it first shows.
    func launch(_ arguments: [String], ready: @autoclosure () -> XCUIElement, timeout: TimeInterval = 60) throws {
        app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "--mock-backend", "--no-autofocus"] + configuration.launchArguments + arguments
        app.launch()
        try require(ready(), timeout: timeout)
    }

    /// Waits for `element`, or throws so the screen is recorded as not opened.
    func require(_ element: XCUIElement, timeout: TimeInterval = 20) throws {
        guard element.waitForExistence(timeout: timeout) else { throw ScreenDidNotOpen(waitingFor: "\(element)") }
    }

    /// Opens one screen and audits it, and with `toTheEnd` its end too when it's taller than the
    /// window: the audit reads only what is on screen. A screen that doesn't open is recorded, and
    /// the walk goes on.
    func check(_ screen: String, toTheEnd: Bool = false, _ open: () throws -> Void) {
        do {
            try open()
            audit(screen)
            if toTheEnd { auditTheEnd(of: screen) }
        } catch {
            record(screen, error)
        }
    }

    /// Scrolls to the end of the screen and audits what shows there, unless nothing moved.
    func auditTheEnd(of screen: String) {
        let top = app.screenshot().pngRepresentation
        for _ in 0..<8 { app.swipeUp(velocity: .fast) }
        settleScroll()
        guard app.screenshot().pngRepresentation != top else { return }
        audit("\(screen), end")
    }

    /// Lets a fling come to rest.
    private func settleScroll() { Thread.sleep(forTimeInterval: 1.5) }

    private func record(_ screen: String, _ error: Error) {
        if app != nil { screenshot("did-not-open-\(screen)-\(configuration)") }
        XCTFail("\(screen) (\(configuration)) didn't open: \(error)")
    }

    func element(_ identifier: String) -> XCUIElement { app.descendants(matching: .any)[identifier].firstMatch }

    func labelled(_ query: XCUIElementQuery, _ text: String) -> XCUIElement {
        query.matching(NSPredicate(format: "label == %@", text)).firstMatch
    }

    /// Keeps a screenshot with the test results.
    func screenshot(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// Waits until on-screen text stops moving, so the audit doesn't pair old frames with new pixels.
    func waitForStillness(timeout: TimeInterval = 4) {
        usleep(600_000)
        let probe = app.staticTexts.firstMatch
        guard probe.exists else { return }
        var last = probe.frame
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            usleep(400_000)
            let now = probe.frame
            if now == last { return }
            last = now
        }
    }

    /// Apple's audit on the current screen, with a screenshot of it kept either way. A finding has
    /// to show up on two passes two seconds apart to count: right after a scroll or a sheet, the
    /// accessibility tree can still hold the old frames, and the audit then reads contrast for text
    /// over pixels that belong to something else. Real defects show on every pass.
    func audit(_ screen: String, file: StaticString = #filePath, line: UInt = #line) {
        waitForStillness()
        screenshot("\(screen) (\(configuration))")
        do {
            var problems = try findings(on: screen)
            if !problems.isEmpty {
                sleep(2)
                let first = problems
                problems = try findings(on: screen)
                if problems.isEmpty {
                    print("\(screen) (\(configuration)): audit findings did not repeat, treated as stale geometry:\n"
                          + first.map(\.description).joined(separator: "\n"))
                }
            }
            guard !problems.isEmpty else { return }
            screenshot("audit-failed-\(screen) (\(configuration))")
            // One line per finding, for collecting a walk's findings from the test log.
            for problem in problems {
                print("AUDIT-FINDING\t\(screen)\t\(configuration)\t\(problem.kind.rawValue)\t\(problem.elementType)\t\(problem.identifier)\t\(problem.label)\t\(problem.frame)\t\(problem.summary)\t\(problem.detail)")
            }
            XCTFail("\(screen) (\(configuration)):\n" + problems.map(\.description).joined(separator: "\n"), file: file, line: line)
        } catch {
            XCTFail("\(screen) (\(configuration)): the audit didn't run: \(error)", file: file, line: line)
        }
    }

    private func findings(on screen: String) throws -> [AuditFinding] {
        let pill = element("mobile-header-pill")
        let headerPill = pill.exists && pill.isHittable ? pill.frame : .zero
        let sharedBy = app.staticTexts["shared-by"]
        let headerBottom = max(headerPill.maxY, headerPill != .zero && sharedBy.exists ? sharedBy.frame.maxY : 0)
        let lazyStacks = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH %@", AuditFilter.lazyStackPrefix))
            .allElementsBoundByIndex.map(\.frame)
        let fittedSheets = AuditFilter.fittedSheets.map { element($0) }.filter(\.exists).map(\.frame)
        let alert = app.alerts.firstMatch
        let pinnedActions = element(AuditFilter.pinnedActionsIdentifier)
        let hasPinnedActions = pinnedActions.exists
        let window = app.windows.firstMatch.frame
        let editor = AuditFilter.trailingEditors.map { element($0) }.first(where: \.exists)
        let editorFrame = editor?.frame ?? .zero
        let trailingEditor = editorFrame == .zero ? CGRect.zero
            : CGRect(x: window.minX, y: editorFrame.minY, width: window.width, height: max(0, window.maxY - editorFrame.minY))
        let editorElements = editor?.descendants(matching: .any).allElementsBoundByIndex.map { (label: $0.label, frame: $0.frame) } ?? []
        let scene = AuditScene(
            window: window,
            tabBar: app.tabBars.firstMatch.exists ? app.tabBars.firstMatch.frame : .zero,
            navigationBar: app.navigationBars.firstMatch.exists ? app.navigationBars.firstMatch.frame : .zero,
            keyboard: app.keyboards.firstMatch.exists ? app.keyboards.firstMatch.frame : .zero,
            headerPill: headerPill,
            headerBottom: headerBottom,
            lazyStacks: lazyStacks,
            fittedSheets: fittedSheets,
            alert: alert.exists ? alert.frame : .zero,
            pinnedActions: hasPinnedActions ? pinnedActions.frame : .zero,
            pinnedActionsContent: hasPinnedActions ? pinnedActions.descendants(matching: .any).allElementsBoundByIndex.map(\.frame) : [],
            trailingEditor: trailingEditor,
            trailingEditorElements: editorElements,
            atDefaultTextSize: !configuration.largestText
        )
        let shown = "\(screen)\t\(configuration)"
        // On a busy machine the audit can run out of time; it is tried again, with a fresh list each time.
        for attempt in 1...Self.auditAttempts {
            let found = FindingLog()
            do {
                try app.performAccessibilityAudit { issue in
                    let finding = AuditFinding(
                        kind: Self.kind(of: issue.auditType),
                        frame: issue.element?.frame ?? .zero,
                        hasElement: issue.element != nil,
                        isEnabled: issue.element?.isEnabled ?? true,
                        isHittable: issue.auditType == .contrast ? issue.element?.isHittable ?? true : true,
                        elementType: issue.element.map { "\($0.elementType.rawValue)" } ?? "",
                        label: issue.element?.label ?? "",
                        identifier: issue.element?.identifier ?? "",
                        summary: issue.compactDescription,
                        detail: issue.detailedDescription
                    )
                    if AuditFilter.isSystemOwned(finding, in: scene) {
                        print("AUDIT-SET-ASIDE\t\(shown)\t\(finding.description)")
                    } else {
                        found.append(finding)
                    }
                    return true
                }
                return found.items
            } catch let error as NSError where Self.isTimeout(error) && attempt < Self.auditAttempts {
                sleep(5)
            }
        }
        return []
    }

    /// How many times an audit that runs out of time is tried.
    nonisolated static let auditAttempts = 4

    /// Whether the audit gave up for lack of time, as it can on a busy machine, so is worth trying again.
    nonisolated static func isTimeout(_ error: NSError) -> Bool {
        (error.domain == "com.apple.xcode.xctest.accessibilityAudit" && error.code == -56)
            || (error.domain == "com.apple.dt.XCTest.XCTFuture" && error.code == 1000)
    }

    nonisolated static func kind(of type: XCUIAccessibilityAuditType) -> AuditFinding.Kind {
        switch type {
        case .contrast: .contrast
        case .elementDetection: .elementDetection
        case .hitRegion: .hitRegion
        case .sufficientElementDescription: .sufficientElementDescription
        case .dynamicType: .dynamicType
        case .textClipped: .textClipped
        case .trait: .trait
        default: .other
        }
    }
}

/// Collects findings from the audit's callback.
final class FindingLog: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [AuditFinding] = []
    func append(_ item: AuditFinding) { lock.withLock { storage.append(item) } }
    var items: [AuditFinding] { lock.withLock { storage } }
}
