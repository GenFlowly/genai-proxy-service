import Foundation
import Testing
@testable import AI_Wrapper

@Suite("Toasts")
@MainActor
struct ToastCenterTests {
    @Test func aToastGoesWhenItsTimeIsUpAndTheOthersStay() {
        var ends: [(seconds: TimeInterval, end: @MainActor () -> Void)] = []
        let center = ToastCenter(after: { seconds, end in ends.append((seconds, end)) })
        center.showToast("first")
        center.showToast("second", duration: 6)
        #expect(ends.map(\.seconds) == [3, 6])
        #expect(center.toasts.map(\.message) == ["first", "second"])

        ends[0].end()
        #expect(center.toasts.map(\.message) == ["second"])
        ends[1].end()
        #expect(center.toasts.isEmpty)
    }

    @Test func theAppsToastsGoByThemselves() async throws {
        let center = ToastCenter()
        center.showToast("short", duration: 0.01)
        while !center.toasts.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
    }
}
