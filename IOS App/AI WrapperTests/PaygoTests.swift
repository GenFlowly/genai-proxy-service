import Foundation
import SwiftUI
import Testing
import UIKit
@testable import AI_Wrapper

/// PAYGO in the app (UA-272): the account class, plan and FREE usage from /onboard, the BYOK
/// pages hidden for PAYGO, and LIMIT_REACHED / NO_PLATFORM_KEY shown from their codes. Every
/// test that changes the shared store does it without suspending and puts it back before it
/// ends, so tests running alongside never see it.
@MainActor
@Suite(.serialized)
struct PaygoTests {
    private let store = PaygoStore.shared
    private let reset = "2099-12-17T00:00:00Z"

    private func usage(limitReached: String? = nil, usdToday: Double = 0.42) -> PaygoUsage {
        PaygoUsage(
            usdToday: usdToday,
            usdMonth: 3.1,
            requestsToday: 37,
            caps: FreeCaps(usdPerDay: 1, usdPerMonth: 10, requestsPerDay: 200),
            resetsAt: reset,
            dayResetsAt: reset,
            monthResetsAt: "2100-01-01T00:00:00Z",
            limitReached: limitReached
        )
    }

    private func height(_ view: some View) -> CGFloat {
        let host = UIHostingController(rootView: view.frame(width: 360))
        return host.sizeThatFits(in: CGSize(width: 360, height: 10_000)).height
    }

    // MARK: /onboard

    @Test func onboardCarriesTheClassTierAndFreeUsage() throws {
        let json = Data(#"""
        {"customerId":"CU-1","accountClass":"PAYGO","tier":"FREE","usage":{"usdToday":0.42,"usdMonth":3.1,"requestsToday":37,
         "caps":{"usdPerDay":1.0,"usdPerMonth":10.0,"requestsPerDay":200},"resetsAt":"2099-12-17T00:00:00Z",
         "dayResetsAt":"2099-12-17T00:00:00Z","monthResetsAt":"2100-01-01T00:00:00Z","limitReached":null}}
        """#.utf8)
        let response = try JSONDecoder().decode(OnboardCustomerResponse.self, from: json)
        #expect(response.accountClass == "PAYGO")
        #expect(response.tier == "FREE")
        #expect(response.usage == usage())

        let byok = try JSONDecoder().decode(OnboardCustomerResponse.self, from: Data(#"{"customerId":"CU-2","accountClass":"BYOK"}"#.utf8))
        #expect(byok.accountClass == "BYOK")
        #expect(byok.usage == nil)
    }

    @Test func theStoreKeepsTheClassForTheNextLaunchAndForgetsAllAtLogout() {
        defer { store.setCustomer(nil) }
        store.replace(customerId: "CU-paygo-test", accountClass: "PAYGO", tier: "FREE", usage: usage())
        #expect(store.isPaygo)
        #expect(store.usage == usage())

        store.setCustomer(nil)
        #expect(store.accountClass == nil)
        #expect(store.usage == nil)

        store.setCustomer("CU-paygo-test")
        #expect(store.accountClass == "PAYGO")
        #expect(store.tier == "FREE")
        #expect(store.usage == nil)

        store.replace(customerId: "CU-paygo-test", accountClass: "SOMETHING", tier: "GOLD", usage: nil)
        #expect(store.accountClass == nil)
        #expect(store.tier == nil)
        CacheStore.shared.remove(StorageSuffix.customerKey("CU-paygo-test", StorageSuffix.accountClass))
    }

    // MARK: BYOK pages

    @Test func aPaygoCustomerHasNoByokSectionAndItsPagesOpenSettingsHome() {
        #expect(SettingsNav.sections(paygo: true).map(\.key) == ["profile", "defaults", "connectors", "usage", "developer"])
        #expect(SettingsNav.sections(paygo: false).map(\.key) == ["profile", "byok", "defaults", "connectors", "usage", "developer"])

        for page in [AppRouter.SettingsSection.llmKeys, .embeddingKeys, .vectorDb, .webSearchKey] {
            #expect(SettingsNav.isByok(page))
            #expect(AppRouter.allowed(.settings(page), paygo: true) == .settings(.account))
            #expect(AppRouter.allowed(.settings(page), paygo: false) == .settings(page))
        }
        #expect(!SettingsNav.isByok(.embeddingModels))
        #expect(AppRouter.allowed(.settings(.embeddingModels), paygo: true) == .settings(.embeddingModels))
    }

    @Test func navigatingToAByokPageAsPaygoLandsOnAccountAndAsByokOpensIt() {
        defer { store.setCustomer(nil) }
        let router = AppRouter()

        store.replace(customerId: "CU-paygo-test", accountClass: "PAYGO", tier: "PAID", usage: nil)
        router.navigate(.settings(.vectorDb))
        #expect(router.route == .settings(.account))

        store.replace(customerId: "CU-paygo-test", accountClass: "BYOK", tier: nil, usage: nil)
        router.navigate(.settings(.vectorDb))
        #expect(router.route == .settings(.vectorDb))

        store.setCustomer(nil)
        router.navigate(.settings(.llmKeys))
        #expect(router.route == .settings(.llmKeys))
        CacheStore.shared.remove(StorageSuffix.customerKey("CU-paygo-test", StorageSuffix.accountClass))
    }

    // MARK: The two messages

    @Test func limitReachedShowsItsResetInLocalTime() {
        let text = serverMessageText(ServerMessage(error: "x", code: "LIMIT_REACHED", params: ["cap": "daily_usd", "resetsAt": reset]))
        #expect(text == "You've reached the free plan's usage limit. It resets at \(LocalTime.text(reset)).")
        #expect(!text.contains("2099-12-17T"))
    }

    @Test func noPlatformKeyShowsTheAppsWording() {
        #expect(serverMessageText(ServerMessage(error: "x", code: "NO_PLATFORM_KEY"))
            == "No AI provider is available for this request right now. Try again later.")
    }

    @Test func localTimeIsTheTimeAloneTodayAndTheDateOtherwise() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let sameDay = try #require(LocalTime.parse("2026-12-16T20:00:00Z"))
        #expect(LocalTime.text("2026-12-17T00:00:00Z", now: sameDay, calendar: calendar) == "4:00 PM")
        let dayAfter = try #require(LocalTime.parse("2026-12-17T20:00:00Z"))
        #expect(LocalTime.text("2027-01-01T00:00:00Z", now: dayAfter, calendar: calendar) == "Dec 31, 4:00 PM")
        #expect(LocalTime.text("2026-12-17T00:00:00", now: sameDay, calendar: calendar) == "4:00 PM")
        #expect(LocalTime.text("2026-12-17T00:00:00.123456Z", now: sameDay, calendar: calendar) == "4:00 PM")
        #expect(LocalTime.text("soon") == "soon")
    }

    @Test func aRefusalInTheStreamCarriesItsCodeAndShowsTheAppsWording() {
        let cb = StreamCallbacks(onDelta: { _ in })
        do {
            _ = try GenerateTextStreamService.processLine(#"{"t":"err","v":"x","c":"NO_PLATFORM_KEY"}"#, cb)
            Issue.record("the error frame did not throw")
        } catch let error as StreamGenerationError {
            #expect(error.serverMessage?.code == "NO_PLATFORM_KEY")
            #expect(error.message == "No AI provider is available for this request right now. Try again later.")
            #expect(PaygoStore.isRefusal(error.serverMessage))
        } catch {
            Issue.record("unexpected \(error)")
        }
    }

    @Test func aTurnRefusedBeforeTheStreamShowsTheMessageAndIsRemembered() {
        let limit = Data(#"{"error":"x","code":"LIMIT_REACHED","params":{"cap":"daily_usd","resetsAt":"2099-12-17T00:00:00Z"}}"#.utf8)
        let limitError = GenerateTextStreamService.paygoRefusal(status: 429, body: limit, of: store.customerId)
        #expect(limitError?.message == "You've reached the free plan's usage limit. It resets at \(LocalTime.text(reset)).")
        #expect(limitError?.status == 429)

        let noKey = Data(#"{"error":"x","code":"NO_PLATFORM_KEY"}"#.utf8)
        let noKeyError = GenerateTextStreamService.paygoRefusal(status: 503, body: noKey, of: store.customerId)
        #expect(noKeyError?.message == "No AI provider is available for this request right now. Try again later.")
        #expect(store.refusal?.code == "NO_PLATFORM_KEY")
        store.clearRefusal(of: store.customerId)

        #expect(GenerateTextStreamService.paygoRefusal(status: 503, body: Data(#"{"error":"busy","code":"OTHER"}"#.utf8), of: store.customerId) == nil)
        #expect(GenerateTextStreamService.paygoRefusal(status: 500, body: noKey, of: store.customerId) == nil)
        #expect(store.refusal == nil)
    }

    // MARK: The notice on memories and the search index

    @Test func theNoticeFollowsUsageAndTheLastRefusal() throws {
        let now = try #require(LocalTime.parse("2099-12-16T18:00:00Z"))
        let afterReset = try #require(LocalTime.parse("2099-12-17T00:00:01Z"))

        #expect(PaygoStore.notice(usage: usage(), refusal: nil, now: now) == nil)
        #expect(PaygoStore.notice(usage: nil, refusal: nil, now: now) == nil)

        let atCap = PaygoStore.notice(usage: usage(limitReached: "daily_usd"), refusal: nil, now: now)
        #expect(atCap == ServerMessage(code: "LIMIT_REACHED", params: ["cap": "daily_usd", "resetsAt": reset]))
        #expect(PaygoStore.notice(usage: usage(limitReached: "daily_usd"), refusal: nil, now: afterReset) == nil)

        let limit = ServerMessage(code: "LIMIT_REACHED", params: ["cap": "daily_requests", "resetsAt": reset])
        #expect(PaygoStore.notice(usage: usage(), refusal: limit, now: now) == limit)
        #expect(PaygoStore.notice(usage: usage(), refusal: limit, now: afterReset) == nil)

        let noKey = ServerMessage(code: "NO_PLATFORM_KEY")
        #expect(PaygoStore.notice(usage: usage(limitReached: "daily_usd"), refusal: noKey, now: now) == noKey)
        #expect(PaygoStore.resetDate(limit) == LocalTime.parse(reset))
    }

    @Test func onlyThePaygoCodesAreRemembered() {
        defer { store.setCustomer(nil) }
        #expect(!store.record(ServerMessage(code: "TURN_RATE_LIMIT"), of: nil))
        #expect(!store.record(nil, of: nil))
        #expect(store.refusal == nil)
        #expect(store.record(ServerMessage(error: "x", code: "LIMIT_REACHED", params: ["resetsAt": reset], detail: "d"), of: nil))
        #expect(store.refusal == ServerMessage(code: "LIMIT_REACHED", params: ["resetsAt": reset]))
        store.clearRefusal(of: nil)
        #expect(store.refusal == nil)
    }

    /// It would stop the next person's work until the limit of the last one resets.
    @Test func aRefusalThatComesLateIsNotTheNextAccounts() {
        defer { store.setCustomer(nil) }
        store.setCustomer("CU-paygo-second")
        let limit = ServerMessage(code: "LIMIT_REACHED", params: ["resetsAt": reset])
        #expect(!store.record(limit, of: "CU-paygo-first"))
        #expect(store.refusal == nil)
        #expect(store.record(limit, of: "CU-paygo-second"))
        store.clearRefusal(of: "CU-paygo-first")
        #expect(store.refusal == limit)
    }

    // MARK: The views

    @Test func thePlanCardShowsEachClassAndTheFreeMeters() {
        defer { store.setCustomer(nil) }
        #expect(height(PlanCardView()) == 0)

        store.replace(customerId: "CU-paygo-test", accountClass: "BYOK", tier: nil, usage: nil)
        let byok = height(PlanCardView())
        #expect(byok > 0)

        store.replace(customerId: "CU-paygo-test", accountClass: "PAYGO", tier: "PAID", usage: nil)
        let paid = height(PlanCardView())
        #expect(paid > 0)

        store.replace(customerId: "CU-paygo-test", accountClass: "PAYGO", tier: "FREE", usage: usage())
        let free = height(PlanCardView())
        #expect(free > paid + 100)

        store.replace(customerId: "CU-paygo-test", accountClass: "PAYGO", tier: "FREE", usage: usage(limitReached: "daily_usd", usdToday: 1.2))
        #expect(height(PlanCardView()) > free)
        CacheStore.shared.remove(StorageSuffix.customerKey("CU-paygo-test", StorageSuffix.accountClass))
    }

    @Test func theMeterIsFullAtTheCapAndTheValueReadsUsedOfCap() {
        #expect(UsageMeterView.fraction(used: 0.42, cap: 1) == 0.42)
        #expect(UsageMeterView.fraction(used: 1.2, cap: 1) >= 1)
        #expect(UsageMeterView.fraction(used: 0, cap: 0) == 1)
        #expect(PlanCardView.ofCap(SettingsFormat.usd(0.42), SettingsFormat.usd(1)) == "$0.42 of $1.00")
        #expect(PlanCardView.ofCap(SettingsFormat.count(37), SettingsFormat.count(200)) == "37 of 200")
    }

    @Test func theNoticeBannerShowsOnlyWhileSomethingStopsTheWork() {
        defer { store.setCustomer(nil) }
        store.replace(customerId: "CU-paygo-test", accountClass: "PAYGO", tier: "FREE", usage: usage())
        #expect(height(PaygoNoticeView()) == 0)

        store.record(ServerMessage(code: "NO_PLATFORM_KEY"), of: store.customerId)
        #expect(height(PaygoNoticeView()) > 0)

        store.clearRefusal(of: store.customerId)
        store.replace(customerId: "CU-paygo-test", accountClass: "PAYGO", tier: "FREE", usage: usage(limitReached: "monthly_usd"))
        #expect(height(PaygoNoticeView()) > 0)
        CacheStore.shared.remove(StorageSuffix.customerKey("CU-paygo-test", StorageSuffix.accountClass))
    }
}
