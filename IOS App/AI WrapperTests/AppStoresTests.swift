import Foundation
import Testing
@testable import AI_Wrapper

/// The stores the App makes and hands to every view.
struct AppStoresTests {
    /// Observing one in the App's body draws every text of the chat again at each of its changes.
    @Test func theAppHoldsTheChatWithoutObservingIt() throws {
        let app = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("AI Wrapper/AI_WrapperApp.swift")
        let source = try String(contentsOf: app, encoding: .utf8)
        for store in ["conversation", "toasts", "router", "history", "memories"] {
            let isHeld = source.contains("@State private var \(store)")
            #expect(isHeld, "\(store)")
        }
    }
}
