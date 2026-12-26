import Testing
import Foundation
#if canImport(Sentry)
import Sentry
#endif
@testable import AI_Wrapper

/// UA-715: a failed request's or a vendor's text never reaches telemetry; only its status and
/// server message code do.
@MainActor
struct TelemetryRedactionTests {
    private static let secret = "QUOTED-FRAGMENT my test came back positive"

    /// Everything Sentry reads from a Swift error: its description, the bridged NSError's
    /// description and user info, and the localized description.
    private func telemetryText(_ error: Error) -> String {
        let bridged = error as NSError
        return [String(describing: error), bridged.description, "\(bridged.userInfo)", error.localizedDescription].joined(separator: "\n")
    }

    @Test func aFailedResponsesBodyIsNeverItsMessage() {
        let error = APIClient.failure(status: 502, body: Data("<html>upstream said \(Self.secret)</html>".utf8))
        #expect(error.message == "Request failed: 502")
        #expect(!error.localizedDescription.contains("QUOTED-FRAGMENT"))
        #expect(error.body.map { String(decoding: $0, as: UTF8.self).contains("QUOTED-FRAGMENT") } == true)
    }

    @Test func theServersOwnMessageStillReachesThePerson() {
        let body = Data(#"{"error":"The provider refused the request","code":"PROVIDER_REFUSED"}"#.utf8)
        let error = APIClient.failure(status: 400, body: body)
        #expect(!error.message.isEmpty)
        #expect(error.message != "Request failed: 400")
    }

    @Test func telemetryGetsTheStatusAndCodeOnly() {
        let body = Data(#"{"error":"Vendor said \#(Self.secret)","code":"VENDOR_ERROR","detail":"\#(Self.secret)"}"#.utf8)
        let reported = AppObservability.reportable(APIClient.failure(status: 401, body: body))
        let text = telemetryText(reported)
        #expect(!text.contains("QUOTED-FRAGMENT"))
        #expect(!text.contains("positive"))
        #expect(!text.contains("Vendor said"))
        #expect(text.contains("401"))
        #expect(text.contains("VENDOR_ERROR"))
        #expect((reported as NSError).code == 401)
    }

    @Test func aVendorFailureMidStreamKeepsOnlyItsCode() {
        let failure = StreamGenerationError(message: "OpenAI: 401 Incorrect API key provided: \(Self.secret)", serverMessage: ServerMessage(code: "AI_AUTH"))
        let text = telemetryText(AppObservability.reportable(failure))
        #expect(!text.contains("QUOTED-FRAGMENT"))
        #expect(text.contains("AI_AUTH"))
    }

    @Test func aGivenUpRecoveryKeepsItsCauseRedacted() {
        let failure = ReplyRecoveryFailed(underlying: APIClient.failure(status: 500, body: Data(Self.secret.utf8)))
        let text = telemetryText(AppObservability.reportable(failure))
        #expect(!text.contains("QUOTED-FRAGMENT"))
        #expect(text.contains("500"))
    }

    @Test func otherErrorsPassThrough() {
        let error = URLError(.badServerResponse)
        #expect((AppObservability.reportable(error) as? URLError)?.code == .badServerResponse)
    }

    @Test func messagesWrittenForThePersonStayOut() {
        #expect(!telemetryText(AppObservability.reportable(UserFacingError(message: Self.secret))).contains("QUOTED-FRAGMENT"))
        #expect(!telemetryText(AppObservability.reportable(DraftSaveFailed(message: Self.secret))).contains("QUOTED-FRAGMENT"))
    }
}

/// UA-725: the privacy manifest declares every required-reason API the app calls.
struct PrivacyManifestTests {
    @Test func systemUptimeIsDeclared() throws {
        let url = try #require(Bundle.main.url(forResource: "PrivacyInfo", withExtension: "xcprivacy"))
        let manifest = try #require(try PropertyListSerialization.propertyList(from: Data(contentsOf: url), format: nil) as? [String: Any])
        let types = try #require(manifest["NSPrivacyAccessedAPITypes"] as? [[String: Any]])
        let reasons = Dictionary(uniqueKeysWithValues: types.compactMap { entry in
            (entry["NSPrivacyAccessedAPIType"] as? String).map { ($0, entry["NSPrivacyAccessedAPITypeReasons"] as? [String] ?? []) }
        })
        // `ProcessInfo.systemUptime` times a swipe's hold (ResponseSwipe).
        #expect(reasons["NSPrivacyAccessedAPICategorySystemBootTime"] == ["35F9.1"])
        #expect(reasons["NSPrivacyAccessedAPICategoryUserDefaults"] == ["CA92.1"])
    }
}

#if canImport(Sentry)
/// UA-727: network breadcrumbs, request spans, trace headers and failed-request events cover the
/// app's own servers only.
struct SentryOwnTrafficTests {
    private static let servers = [URL(string: "https://api.genflowly.com")!, URL(string: "https://njcnp6og90.execute-api.us-east-1.amazonaws.com/support")!]

    private func configured() -> Options {
        let options = Options()
        SentryOptionsBuilder.configure(options, dsn: "https://public@o0.ingest.sentry.io/0", environment: "test", release: "test@1", ownServers: Self.servers)
        return options
    }

    private func patterns(_ targets: [Any]) -> [String] {
        targets.compactMap { ($0 as? NSRegularExpression)?.pattern }
    }

    @Test func traceHeadersAndFailedRequestsGoToOurServersOnly() {
        let options = configured()
        #expect(patterns(options.tracePropagationTargets).count == 2)
        #expect(patterns(options.tracePropagationTargets) == patterns(options.failedRequestTargets))
        #expect(!patterns(options.tracePropagationTargets).contains(".*"))
        #expect(options.sendDefaultPii == false)
    }

    @Test func anotherSitesRequestLeavesNoBreadcrumb() throws {
        let options = configured()
        let favicon = Breadcrumb(level: .info, category: "http")
        favicon.setData(value: "https://oysterlink.com/favicon.ico", key: "url")
        #expect(options.beforeBreadcrumb?(favicon) == nil)

        let ours = Breadcrumb(level: .info, category: "http")
        ours.setData(value: "https://api.genflowly.com/api/v1/onboard", key: "url")
        ours.setData(value: "q=private", key: "http.query")
        let kept = try #require(options.beforeBreadcrumb?(ours))
        #expect(kept.data?["http.query"] == nil)

        let navigation = Breadcrumb(level: .info, category: "navigation")
        #expect(options.beforeBreadcrumb?(navigation) != nil)
    }

    @Test func anotherSitesRequestSpanIsDropped() {
        let own = SentryOwnTraffic(Self.servers)
        #expect(!own.keepsSpan(operation: "http.client", description: "GET https://oysterlink.com/favicon.ico", data: [:]))
        #expect(!own.keepsSpan(operation: "http.client", description: nil, data: ["url": "https://lh3.googleusercontent.com/a/avatar"]))
        #expect(own.keepsSpan(operation: "http.client", description: "GET https://api.genflowly.com/api/v1/onboard", data: [:]))
        #expect(own.keepsSpan(operation: "http.client", description: nil, data: ["url": "https://api.genflowly.com/api/v1/onboard"]))
        #expect(own.keepsSpan(operation: "ui.load", description: "ChatView", data: [:]))
    }

    @Test func anEventForAnotherSiteLosesTheRequest() throws {
        let options = configured()
        let event = Event(level: .error)
        let request = SentryRequest()
        request.url = "https://oysterlink.com/favicon.ico"
        event.request = request
        let favicon = Breadcrumb(level: .info, category: "http")
        favicon.setData(value: "https://oysterlink.com/favicon.ico", key: "url")
        event.breadcrumbs = [favicon, Breadcrumb(level: .info, category: "navigation")]
        let sent = try #require(options.beforeSend?(event))
        #expect(sent.request == nil)
        #expect(sent.breadcrumbs?.map(\.category) == ["navigation"])

        let ours = Event(level: .error)
        let ownRequest = SentryRequest()
        ownRequest.url = "https://api.genflowly.com/api/v1/onboard"
        ours.request = ownRequest
        #expect(options.beforeSend?(ours)?.request?.url == "https://api.genflowly.com/api/v1/onboard")
    }
}
#endif
