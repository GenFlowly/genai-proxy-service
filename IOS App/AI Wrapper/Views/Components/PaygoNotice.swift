import SwiftUI

extension View {
    /// Bumps `tick` a second after the limit `notice` reports resets, so the view reads the
    /// notice again then (usePaygo.ts usePaygoNotice).
    func refreshAtReset(of notice: ServerMessage?, tick: Binding<Int>) -> some View {
        task(id: PaygoStore.resetDate(notice)) {
            guard let reset = PaygoStore.resetDate(notice) else { return }
            let wait = max(reset.timeIntervalSinceNow, 0) + 1
            try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
            if !Task.isCancelled { tick.wrappedValue += 1 }
        }
    }
}

/// A banner on the screens whose work needs the AI (memories, the search index): why it can't
/// run right now, in the server message's own words, with the reset time for a limit
/// (PaygoNotice.tsx). Nothing while nothing stops it, and no request of its own: it reads
/// /onboard's usage and the last refusal.
struct PaygoNoticeView: View {
    @ObservedObject private var paygo = PaygoStore.shared
    @State private var tick = 0

    var body: some View {
        let _ = tick
        if let notice = paygo.notice(now: Date()) {
            HStack(alignment: .top, spacing: 8) {
                WebIcon(name: "info", size: 16, color: AppTheme.danger)
                    .padding(.top, 2)
                Text(serverMessageText(notice))
                    .webText(14, lineHeight: 20.3)
                    .foregroundStyle(AppTheme.textPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(AppTheme.dangerSubtle, in: RoundedRectangle(cornerRadius: 14))
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("paygo-notice")
            .refreshAtReset(of: notice, tick: $tick)
        }
    }
}
