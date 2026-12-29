import Foundation
import Combine

/// The customer's class, plan and FREE usage (from /onboard) and the last PAYGO refusal the app
/// saw (genai-react-app/src/stores/paygoStore.ts). Only the class and tier are cached, so a
/// relaunch hides the BYOK pages before /onboard answers; usage and refusals are for this
/// session only. It makes no request of its own.
@MainActor
final class PaygoStore: ObservableObject {
    static let shared = PaygoStore()

    /// The codes a PAYGO request is refused with: a FREE cap reached, or no provider available.
    nonisolated static let refusalCodes: Set<String> = ["LIMIT_REACHED", "NO_PLATFORM_KEY"]
    nonisolated static let accountClasses: Set<String> = ["BYOK", "PAYGO"]
    nonisolated static let tiers: Set<String> = ["FREE", "PAID"]

    /// BYOK, PAYGO, or nil until /onboard says (treated like BYOK).
    @Published private(set) var accountClass: String?
    @Published private(set) var tier: String?
    /// Usage against the FREE caps from the last /onboard, PAYGO FREE only.
    @Published private(set) var usage: PaygoUsage?
    /// The last LIMIT_REACHED or NO_PLATFORM_KEY a request was refused with this session.
    @Published private(set) var refusal: ServerMessage?

    /// Whose plan this is. A refusal is of the account that asked, which may not be the one that is there when it comes.
    private(set) var customerId: String?

    private struct CachedClass: Codable {
        var accountClass: String?
        var tier: String?
    }

    var isPaygo: Bool { accountClass == "PAYGO" }

    nonisolated static func isRefusal(_ message: ServerMessage?) -> Bool {
        message?.code.map(refusalCodes.contains) ?? false
    }

    /// Switches the active customer and paints their cached class; nil (logout) forgets everything.
    func setCustomer(_ id: String?) {
        if let id, id == customerId { return }
        customerId = id
        let cached = id.flatMap { CacheStore.shared.read(CachedClass.self, key: StorageSuffix.customerKey($0, StorageSuffix.accountClass)) }
        accountClass = cached?.accountClass.flatMap { Self.accountClasses.contains($0) ? $0 : nil }
        tier = cached?.tier.flatMap { Self.tiers.contains($0) ? $0 : nil }
        usage = nil
        refusal = nil
    }

    /// The class, tier and usage from an /onboard response.
    func replace(customerId id: String, accountClass newClass: String?, tier newTier: String?, usage newUsage: PaygoUsage?) {
        if id != customerId { refusal = nil }
        customerId = id
        let validClass = newClass.flatMap { Self.accountClasses.contains($0) ? $0 : nil }
        let validTier = newTier.flatMap { Self.tiers.contains($0) ? $0 : nil }
        if accountClass != validClass { accountClass = validClass }
        if tier != validTier { tier = validTier }
        if usage != newUsage { usage = newUsage }
        CacheStore.shared.write(CachedClass(accountClass: validClass, tier: validTier), key: StorageSuffix.customerKey(id, StorageSuffix.accountClass))
    }

    /// Remembers `message` when it is a PAYGO refusal; returns whether it was one.
    @discardableResult
    func record(_ message: ServerMessage?, of asker: String?) -> Bool {
        guard let message, Self.isRefusal(message), asker == customerId else { return false }
        refusal = ServerMessage(code: message.code, params: message.params)
        return true
    }

    /// A request got through, so the last refusal no longer holds.
    func clearRefusal(of asker: String?) {
        if refusal != nil, asker == customerId { refusal = nil }
    }

    /// Why work that needs the AI can't run now, as a server message (usePaygo.ts paygoNotice):
    /// the last LIMIT_REACHED until its reset, the last NO_PLATFORM_KEY, or, from /onboard, a
    /// FREE cap reached until its reset. Nil when nothing stops it.
    nonisolated static func notice(usage: PaygoUsage?, refusal: ServerMessage?, now: Date) -> ServerMessage? {
        if refusal?.code == "NO_PLATFORM_KEY" { return refusal }
        if let refusal, refusal.code == "LIMIT_REACHED" {
            guard let reset = refusal.params?["resetsAt"].flatMap(LocalTime.parse) else { return refusal }
            if reset > now { return refusal }
        }
        if let usage, let cap = usage.limitReached, let reset = LocalTime.parse(usage.resetsAt), reset > now {
            return ServerMessage(code: "LIMIT_REACHED", params: ["cap": cap, "resetsAt": usage.resetsAt])
        }
        return nil
    }

    func notice(now: Date = Date()) -> ServerMessage? {
        Self.notice(usage: usage, refusal: refusal, now: now)
    }

    /// When the notice's limit resets, for a view to look again then.
    nonisolated static func resetDate(_ notice: ServerMessage?) -> Date? {
        notice?.params?["resetsAt"].flatMap(LocalTime.parse)
    }
}
