import SwiftUI

// MARK: - Profile › Account › Plan (PlanCard.tsx)

/// One FREE limit: what is used of it, a thin bar that turns red at the limit, and when it
/// resets in local time.
struct UsageMeterView: View {
    let label: String
    let used: Double
    let cap: Double
    /// "$0.42 of $1.00"
    let value: String
    /// When this limit resets, ISO-8601 UTC.
    let resetsAt: String
    let identifier: String

    static func fraction(used: Double, cap: Double) -> Double {
        cap > 0 ? used / cap : 1
    }

    var body: some View {
        let fraction = Self.fraction(used: used, cap: cap)
        let clamped = fraction.isFinite ? min(max(fraction, 0), 1) : 0
        VStack(alignment: .leading, spacing: 6) {
            Text(label)
                .webText(12, 500)
                .foregroundStyle(AppTheme.textMuted)
            Text(value)
                .webText(14, 500)
                .monospacedDigit()
                .foregroundStyle(AppTheme.textPrimary)
            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    Capsule().fill(AppTheme.surfaceInset)
                    Rectangle()
                        .fill(fraction >= 1 ? AppTheme.danger : AppTheme.primary)
                        .frame(width: proxy.size.width * clamped)
                }
                .clipShape(RoundedRectangle(cornerRadius: 3))
            }
            .frame(height: 6)
            .accessibilityElement()
            .accessibilityLabel(label)
            .accessibilityValue("\(Int((clamped * 100).rounded()))%")
            Text(L("settingsPage.plan.resets", ["time": LocalTime.text(resetsAt)]))
                .webText(12)
                .foregroundStyle(AppTheme.textMuted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }
}

/// How the customer's AI runs (their own keys, or pay as you go) and, on the free plan, today's
/// and this month's usage against its limits, from /onboard. Nothing until the account has a class.
struct PlanCardView: View {
    @ObservedObject private var paygo = PaygoStore.shared
    @State private var tick = 0

    var body: some View {
        let _ = tick
        if paygo.accountClass == "BYOK" {
            SettingsCard(title: L("settingsPage.plan.card")) {
                SettingsRow(label: L("settingsPage.plan.byok"), description: L("settingsPage.plan.byokText"))
            }
            .accessibilityIdentifier("plan-card")
        } else if paygo.isPaygo {
            let notice = paygo.notice(now: Date())
            paygoCard(notice)
                .refreshAtReset(of: notice, tick: $tick)
        }
    }

    private var free: Bool { paygo.tier != "PAID" }

    private func paygoCard(_ notice: ServerMessage?) -> some View {
        SettingsCard(title: L("settingsPage.plan.card")) {
            if let tier = paygo.tier {
                StatusPill(kind: notice?.code == "LIMIT_REACHED" ? .warn : .neutral, text: L(tier == "PAID" ? "settingsPage.plan.paid" : "settingsPage.plan.free"))
                    .accessibilityIdentifier("plan-tier")
            }
        } content: {
            SettingsRow(label: L("settingsPage.plan.paygo"), description: L(free ? "settingsPage.plan.freeText" : "settingsPage.plan.paidText"))
            if let notice {
                Text(serverMessageText(notice))
                    .webText(14, lineHeight: 20.3)
                    .foregroundStyle(AppTheme.textPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(AppTheme.dangerSubtle, in: RoundedRectangle(cornerRadius: 10))
                    .accessibilityIdentifier("plan-notice")
            }
            if free, let usage = paygo.usage {
                VStack(spacing: 12) {
                    UsageMeterView(
                        label: L("settingsPage.plan.today"),
                        used: usage.usdToday,
                        cap: usage.caps.usdPerDay,
                        value: Self.ofCap(SettingsFormat.usd(usage.usdToday), SettingsFormat.usd(usage.caps.usdPerDay)),
                        resetsAt: usage.dayResetsAt,
                        identifier: "plan-meter-today"
                    )
                    UsageMeterView(
                        label: L("settingsPage.plan.month"),
                        used: usage.usdMonth,
                        cap: usage.caps.usdPerMonth,
                        value: Self.ofCap(SettingsFormat.usd(usage.usdMonth), SettingsFormat.usd(usage.caps.usdPerMonth)),
                        resetsAt: usage.monthResetsAt,
                        identifier: "plan-meter-month"
                    )
                    UsageMeterView(
                        label: L("settingsPage.plan.requestsToday"),
                        used: Double(usage.requestsToday),
                        cap: Double(usage.caps.requestsPerDay),
                        value: Self.ofCap(SettingsFormat.count(usage.requestsToday), SettingsFormat.count(usage.caps.requestsPerDay)),
                        resetsAt: usage.dayResetsAt,
                        identifier: "plan-meter-requests"
                    )
                }
                .padding(.top, 4)
            }
        }
        .accessibilityIdentifier("plan-card")
    }

    static func ofCap(_ used: String, _ cap: String) -> String {
        L("settingsPage.plan.ofCap", ["used": used, "cap": cap])
    }
}
