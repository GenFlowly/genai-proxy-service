import XCTest

/// UA-184: Apple's accessibility audit on every screen, in light, dark and the largest text size.
/// Every screen opens from debug fixtures with `--mock-backend`, so no test reaches a server or
/// writes to an account. Streaming can't be driven here (XCUITest waits for the app to idle before
/// each tap), so the chat screens show finished turns, and a run already paused on its request.
final class AccessibilityAuditUITests: AuditedUITestCase {
    private static let systemAgent = "GRP7C7B8B103694"

    /// The chat's "More actions" menu, then one of its items.
    private func pickFromChatMenu(_ item: String) throws {
        let more = app.buttons["More actions"]
        try require(more)
        more.tap()
        let entry = labelled(app.buttons, item)
        try require(entry, timeout: 10)
        entry.tap()
    }

    /// Lets the landing scroll (0.1s after the response appears) finish.
    private func settle() { Thread.sleep(forTimeInterval: 1.5) }

    func testLandingAndSignIn() {
        walk {
            check("Landing") {
                try launch(["--logout"], ready: app.buttons["l1-menu-login"])
            }
            // A page that needs an account, signed out: the app's own sign-in prompt. Sign-in itself
            // is Auth0's web page in the system's browser sheet, which is neither the app's nor offline.
            check("Sign-in required") {
                try launch(["--logout", "-route", "memory"], ready: labelled(app.buttons, "Login"))
            }
        }
    }

    func testChat() {
        walk {
            check("Chat, empty") {
                try launch(["--mock-new-chat"], ready: app.textViews["composer-text"])
            }
            check("Chat, one reply") {
                try launch(["--mock-short-conversation"], ready: labelled(app.buttons, "Fork"))
                settle()
            }
            check("Chat, two replies") {
                try launch(["--mock-conversation"], ready: app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Toggle ")).firstMatch)
                settle()
            }
            check("Chat, sources under the reply") {
                let sources = labelled(app.staticTexts, "Sources")
                for _ in 0..<30 where !(sources.exists && sources.isHittable) { app.swipeUp() }
                try require(sources, timeout: 2)
                app.swipeUp()
                settle()
            }
            // Opened from launch arguments: a panel opened with a tap can close again during the audit.
            check("Chat, thinking panel open") {
                try launch(["--mock-conversation", "-activityPanel", "story"], ready: element("activity-tab-story"))
                settle()
            }
            check("Chat, sources (Evidence)") {
                try launch(["--mock-conversation", "-activityPanel", "evidence"], ready: element("activity-evidence"))
                settle()
            }
            check("Chat, approval waiting", toTheEnd: true) {
                try launch(["--mock-approval"], ready: element("run-request"))
            }
        }
    }

    func testHistoryModelPickerAndShare() {
        walk {
            check("History", toTheEnd: true) {
                try launch(["-route", "history"], ready: element("conv-history-item-mock"))
            }
            check("Model picker", toTheEnd: true) {
                try launch(["--mock-conversation"], ready: app.buttons["More actions"])
                try pickFromChatMenu("AI Settings")
                try require(labelled(app.buttons, "Close Settings"))
                try require(labelled(app.staticTexts, "Models"))
            }
            check("Share sheet", toTheEnd: true) {
                try launch(["--mock-conversation"], ready: app.buttons["More actions"])
                try pickFromChatMenu("Share")
                try require(labelled(app.staticTexts, "Share Options"))
                try require(element("share-user-menu-mock-grace"))
            }
        }
    }

    func testAgents() {
        walk {
            check("Agents list") {
                try launch(["-route", "agents"], ready: app.buttons["agent-tile-toggle-\(Self.systemAgent)"])
            }
            check("Agents, a tile expanded", toTheEnd: true) {
                let toggle = app.buttons["agent-tile-toggle-\(Self.systemAgent)"]
                try require(toggle)
                toggle.tap()
                try require(element("agent-tile-steps-\(Self.systemAgent)"))
            }
            check("Agent details", toTheEnd: true) {
                let details = app.buttons["agents-details-button"]
                try require(details)
                details.tap()
                try require(element("agent-details-sheet"))
            }
            // Editing an agent needs a desktop: on a phone its route shows where to open it.
            check("Agent editor") {
                try launch(["--edit-first-agent"], ready: element("agent-desktop-url"))
            }
            check("Agents menu") {
                try launch(["-route", "agentsmenu"], ready: element("menu-create-agent-button"))
            }
        }
    }

    func testInstructionsAndMemory() {
        walk {
            check("Instructions", toTheEnd: true) {
                try launch(["-route", "instructions"], ready: element("instruction-sheet"))
            }
            check("Instructions menu") {
                try launch(["-route", "instructionsmenu"], ready: element("instructions-card-menu"))
            }
            check("Memory menu") {
                try launch(["-route", "memorymenu"], ready: element("memory-scope-core"))
            }
            check("Memory list", toTheEnd: true) {
                try launch(["-route", "memory"], ready: element("memory-card-MEM#mock-short"))
            }
            check("Memory detail", toTheEnd: true) {
                try launch(["-memoryDetailId", "MEM#mock-short"], ready: element("memory-text-shown"))
            }
        }
    }

    /// Every Settings page: its `-route` name, its name in the menu, and what shows once its fixture loaded.
    private static let settingsPages: [(route: String, name: String, ready: String?)] = [
        ("account", "Profile › Account", "username-input"),
        ("privacysettings", "Profile › Privacy", "ai-data-sharing"),
        ("blocked", "Profile › Blocked users", "unblock-mock-blocked"),
        ("deletedata", "Profile › Delete your data", nil),
        ("aikeys", "BYOK › LLM API Keys", "vendor-key-card-OPENAI"),
        ("embeddingkeys", "BYOK › Embedding Model API Keys", nil),
        ("vectordb", "BYOK › Vector DB Connection", "vector-db-connected"),
        ("websearchkey", "BYOK › Web Search API Key", "web-search-credential"),
        ("defaults", "Defaults › Agents", "default-agent-CONVERSATION"),
        ("memorysettings", "Defaults › Memory", nil),
        ("searchindex", "Defaults › Search index", nil),
        ("embeddingmodels", "Defaults › Embedding models", "embedding-model-card"),
        ("usage", "Cost and Usage › LLM Models", nil),
        ("usageembedding", "Cost and Usage › Embedding Models", nil),
        ("usagevectordb", "Cost and Usage › Vector DB", "vector-db-usage-table"),
        ("usagewebsearch", "Cost and Usage › Web Search", "web-search-usage-table"),
        ("developer", "Developer", "revoke-key-mock-key"),
        ("tools", "Tools", nil),
        ("connectors", "Connectors", "connector-card-mock-connector"),
    ]

    func testSettings() {
        walk {
            check("Settings menu", toTheEnd: true) {
                try launch(["-route", "settingsmenu"], ready: element("settings-menu-logout"))
            }
            check("Settings › BYOK › LLM API Keys, about") {
                try launch(["-route", "aikeys", "--settings-info"], ready: element("settings-info-drawer"))
            }
            for page in Self.settingsPages {
                check("Settings › \(page.name)", toTheEnd: true) {
                    try launch(["-route", page.route], ready: element("mobile-header-title"))
                    if let ready = page.ready { try require(element(ready)) } else { settle() }
                }
            }
        }
    }

    func testOnboardingSupportAndModeration() {
        walk {
            check("AI data consent", toTheEnd: true) {
                try launch(["--show-ai-consent"], ready: element("ai-data-consent-screen"))
            }
            check("Onboarding", toTheEnd: true) {
                try launch(["--show-onboarding"], ready: labelled(app.staticTexts, "Connect an AI model"))
            }
            check("Support", toTheEnd: true) {
                try launch(["-route", "support"], ready: element("support-message"))
            }
            check("Moderation, report", toTheEnd: true) {
                try launch(["--mock-conversation", "--mock-shared-view"], ready: app.staticTexts["shared-by"])
                try pickFromChatMenu("Report conversation")
                try require(app.buttons["report-reason-SPAM"])
            }
            check("Moderation, block") {
                try launch(["--mock-conversation", "--mock-shared-view"], ready: app.staticTexts["shared-by"])
                try pickFromChatMenu("Block @ada")
                try require(app.alerts.firstMatch)
            }
        }
    }

    func testSharedConversation() {
        walk {
            check("Shared conversation") {
                try launch(["--mock-conversation", "--mock-shared-view"], ready: app.staticTexts["shared-by"])
                settle()
            }
        }
    }
}
