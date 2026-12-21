import Testing
import SwiftUI
import UIKit
@testable import AI_Wrapper

/// The phone settings forms: a field whose label is long gets the label above it, so its value
/// keeps the row's width (the connector form's address, UA-84).
@MainActor
struct FormLayoutTests {
    /// About what a settings card leaves for its fields on a 402pt-wide phone.
    private static let rowWidth: CGFloat = 340

    private func valueWidth(stacked: Bool) throws -> CGFloat {
        let host = UIHostingController(rootView: InputTextWithHint(
            hint: L("settingsPage.connectorsSettings.specUrlHint"),
            placeholder: L("settingsPage.connectorsSettings.specUrlPlaceholder"),
            text: .constant("https://httpbin.org/spec.json"),
            keyboard: .URL,
            stacked: stacked
        ).frame(width: Self.rowWidth))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: Self.rowWidth, height: 200))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        func field(in view: UIView) -> UITextField? {
            view as? UITextField ?? view.subviews.lazy.compactMap(field).first
        }
        return try #require(field(in: host.view)).frame.width
    }

    @Test func anAddressUnderItsLabelKeepsTheWholeRow() throws {
        let beside = try valueWidth(stacked: false)
        let under = try valueWidth(stacked: true)
        #expect(beside < 120, "beside its label the address gets \(beside)pt")
        #expect(under >= Self.rowWidth - 24 - 2, "under its label the address gets \(under)pt")
    }
}
