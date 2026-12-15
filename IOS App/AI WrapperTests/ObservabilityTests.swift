import Testing
import Foundation
#if canImport(Sentry)
import Sentry
#endif
@testable import AI_Wrapper

@MainActor
struct ReplyTimingTests {
    private final class RecordingReply: ReplyTiming {
        var firstTokens = 0
        var finishes: [Error?] = []
        func firstToken() { firstTokens += 1 }
        func finish(error: Error?) { finishes.append(error) }
    }

    private final class RecordingReporter: ErrorReporter {
        let reply = RecordingReply()
        var started: [(vendor: String, model: String)] = []
        func capture(_ error: Error, context: [String: String]) {}
        func captureMessage(_ message: String) {}
        func startReply(vendor: String, model: String) -> ReplyTiming {
            started.append((vendor, model))
            return reply
        }
    }

    private struct Failure: Error {}

    private let aiConfig = AIConfig(aiVendor: .openai, model: "gpt-5.4-nano")

    @Test func startsTaggedWithTheVendorAndModelAndFinishesOK() async throws {
        let reporter = RecordingReporter()
        let result = try await AppObservability.timeReply(aiConfig, reporter: reporter) { reply in
            reply.firstToken()
            return "done"
        }
        #expect(result == "done")
        #expect(reporter.started.map(\.vendor) == ["OPENAI"])
        #expect(reporter.started.map(\.model) == ["gpt-5.4-nano"])
        #expect(reporter.reply.firstTokens == 1)
        #expect(reporter.reply.finishes.count == 1)
        #expect(reporter.reply.finishes.first! == nil)
    }

    @Test func finishesWithTheErrorAndRethrowsIt() async {
        let reporter = RecordingReporter()
        await #expect(throws: Failure.self) {
            try await AppObservability.timeReply(aiConfig, reporter: reporter) { _ in throw Failure() }
        }
        #expect(reporter.reply.finishes.count == 1)
        #expect(reporter.reply.finishes.first! is Failure)
    }

    @Test func reportersWithoutTimingIgnoreTheReply() {
        let reply = LoggingErrorReporter().startReply(vendor: "OPENAI", model: "gpt-5.4-nano")
        #expect(reply is UntimedReply)
    }
}

#if canImport(Sentry)
struct SentryScrubbingTests {
    @Test func breadcrumbsLoseTheQueryAndKeepTheRest() throws {
        let breadcrumb = Breadcrumb(level: .info, category: "http")
        breadcrumb.setData(value: "https://api.genflowly.com/api/search", key: "url")
        breadcrumb.setData(value: "q=private%20words&types=chat", key: "http.query")
        breadcrumb.setData(value: "top", key: "http.fragment")
        let scrubbed = try #require(SentryScrubbing.breadcrumb(breadcrumb))
        #expect(scrubbed.data?["url"] as? String == "https://api.genflowly.com/api/search")
        #expect(scrubbed.data?["http.query"] == nil)
        #expect(scrubbed.data?["http.fragment"] == nil)
    }

    @Test func failedRequestEventsLoseTheQuery() throws {
        let event = Event(level: .error)
        let request = SentryRequest()
        request.url = "https://api.genflowly.com/api/search"
        request.queryString = "q=private%20words"
        request.fragment = "top"
        event.request = request
        let scrubbed = try #require(SentryScrubbing.event(event))
        #expect(scrubbed.request?.url == "https://api.genflowly.com/api/search")
        #expect(scrubbed.request?.queryString == nil)
        #expect(scrubbed.request?.fragment == nil)
    }

    @Test func anErrorsFailingURLLosesItsQueryInTheTextAndUserInfo() throws {
        let failing = "https://api.genflowly.com/api/v1/runs/run_1/stream?conversationId=8b98d27e&fromSeq=0"
        let event = Event(level: .error)
        let exception = Exception(value: "Error Domain=NSURLErrorDomain Code=-1005 NSErrorFailingURLKey=\(failing), x=1", type: "NSURLErrorDomain")
        event.exceptions = [exception]
        event.context = ["user info": ["NSErrorFailingURLKey": failing, "NSErrorFailingURLStringKey": failing, "_kCFStreamErrorCodeKey": 53]]
        let scrubbed = try #require(SentryScrubbing.event(event))
        let path = "https://api.genflowly.com/api/v1/runs/run_1/stream"
        #expect(scrubbed.exceptions?.first?.value == "Error Domain=NSURLErrorDomain Code=-1005 NSErrorFailingURLKey=\(path), x=1")
        #expect(scrubbed.context?["user info"]?["NSErrorFailingURLKey"] as? String == path)
        #expect(scrubbed.context?["user info"]?["NSErrorFailingURLStringKey"] as? String == path)
        #expect(scrubbed.context?["user info"]?["_kCFStreamErrorCodeKey"] as? Int == 53)
    }

    @Test func signedLinksLoseTheirSignature() {
        let signed = "PUT https://bucket.s3.amazonaws.com/a/b.png?X-Amz-Credential=AKIA123&X-Amz-Signature=abc failed"
        #expect(SentryScrubbing.stripQueries(signed) == "PUT https://bucket.s3.amazonaws.com/a/b.png failed")
    }
}

struct SentryFailedRequestsTests {
    private static let targets = SentryFailedRequests.targets([
        URL(string: "https://api.genflowly.com")!,
        URL(string: "http://localhost:8080")!,
        URL(string: "https://njcnp6og90.execute-api.us-east-1.amazonaws.com/support")!,
    ])

    private static func reported(_ url: String) -> Bool {
        targets.contains { $0.firstMatch(in: url, range: NSRange(url.startIndex..., in: url)) != nil }
    }

    @Test func ourServersFailuresAreReported() {
        #expect(Self.reported("https://api.genflowly.com/api/v1/onboard"))
        #expect(Self.reported("https://API.genflowly.com/api/v1/onboard"))
        #expect(Self.reported("https://api.genflowly.com"))
        #expect(Self.reported("https://api.genflowly.com?x=1"))
        #expect(Self.reported("http://localhost:8080/api/v1/runs/run_1/stream"))
        #expect(Self.reported("https://njcnp6og90.execute-api.us-east-1.amazonaws.com/support"))
    }

    @Test func otherSitesFailuresAreNot() {
        #expect(!Self.reported("https://oysterlink.com/favicon.ico"))
        #expect(!Self.reported("https://api.genflowly.com.example.org/favicon.ico"))
        #expect(!Self.reported("https://example.org/?next=https://api.genflowly.com/"))
        #expect(!Self.reported("http://localhost:80801/api"))
        #expect(!Self.reported("http://localhost/api"))
        #expect(!Self.reported("http://api.genflowly.com/api/v1/onboard"))
    }
}

struct SentryAppHangFilterTests {
    private static let app = "/private/var/containers/Bundle/Application/B3BEE6B3/AI Wrapper.app/AI Wrapper"
    private static let swiftUI = "/System/Library/Frameworks/SwiftUI.framework/SwiftUI"
    private static let uiKit = "/System/Library/PrivateFrameworks/UIKitCore.framework/UIKitCore"
    private static let graphicsServices = "/System/Library/PrivateFrameworks/GraphicsServices.framework/GraphicsServices"
    private static let coreFoundation = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
    private static let kernel = "/usr/lib/system/libsystem_kernel.dylib"

    /// Oldest first, from `start` to `GSEventRunModal`.
    private static let mainRunLoop = ["/usr/lib/dyld", app, app, swiftUI, swiftUI, swiftUI, uiKit, graphicsServices]

    /// The main thread of an iPhone app hang report that waited for input the whole time.
    private static let waitingForInput = mainRunLoop + [coreFoundation, coreFoundation, coreFoundation, kernel, kernel, kernel, kernel]

    private func appHang(_ images: [String], type: String = "App Hang Fully Blocked", mechanism: String = "AppHang") -> Event {
        let exception = Exception(value: "App hanging between 155.4 and 156.2 seconds.", type: type)
        exception.mechanism = Mechanism(type: mechanism)
        exception.stacktrace = SentryStacktrace(frames: images.map { image in
            let frame = Frame()
            frame.package = image
            return frame
        }, registers: [:])
        let event = Event(level: .error)
        event.exceptions = [exception]
        return event
    }

    @Test func aHangWhileTheRunLoopWaitsForInputIsDropped() {
        #expect(SentryAppHangFilter.isIdleMainThread(appHang(Self.waitingForInput)))
        #expect(SentryAppHangFilter.isIdleMainThread(appHang(Self.waitingForInput, type: "App Hang Non Fully Blocked")))
        #expect(SentryAppHangFilter.isIdleMainThread(appHang(Self.waitingForInput, type: "Fatal App Hang Fully Blocked")))
    }

    @Test func simulatorImagePathsMatchToo() {
        let runtime = "/Library/Developer/CoreSimulator/Volumes/iOS_23F77/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 26.5.simruntime/Contents/Resources/RuntimeRoot"
        let images = Self.waitingForInput.map { $0.hasPrefix("/System") || $0.hasPrefix("/usr") ? runtime + $0 : $0 }
        #expect(SentryAppHangFilter.isIdleMainThread(appHang(images)))
    }

    @Test func aHangInAppCodeIsKept() {
        let swiftData = "/System/Library/Frameworks/SwiftData.framework/SwiftData"
        let images = Self.mainRunLoop + [Self.coreFoundation, Self.coreFoundation, Self.uiKit, Self.swiftUI, Self.app, swiftData, Self.kernel]
        #expect(!SentryAppHangFilter.isIdleMainThread(appHang(images)))
    }

    @Test func aHangInSystemCodeAboveTheRunLoopIsKept() {
        let quartzCore = "/System/Library/Frameworks/QuartzCore.framework/QuartzCore"
        let images = Self.mainRunLoop + [Self.coreFoundation, Self.coreFoundation, quartzCore, Self.kernel]
        #expect(!SentryAppHangFilter.isIdleMainThread(appHang(images)))
    }

    @Test func aNestedRunLoopInAppCodeIsKept() {
        let images = Self.mainRunLoop + [Self.coreFoundation, Self.app, Self.coreFoundation, Self.coreFoundation, Self.kernel]
        #expect(!SentryAppHangFilter.isIdleMainThread(appHang(images)))
    }

    @Test func beforeSendDropsOnlyTheIdleHangAndStillScrubs() throws {
        #expect(SentryAppHangFilter.beforeSend(appHang(Self.waitingForInput)) == nil)
        let real = appHang(Self.mainRunLoop + [Self.coreFoundation, Self.app, Self.kernel])
        #expect(SentryAppHangFilter.beforeSend(real) === real)
        let failedRequest = Event(level: .error)
        let request = SentryRequest()
        request.queryString = "q=private%20words"
        failedRequest.request = request
        #expect(try #require(SentryAppHangFilter.beforeSend(failedRequest)).request?.queryString == nil)
    }

    @Test func otherEventsAreKept() {
        #expect(!SentryAppHangFilter.isIdleMainThread(appHang(Self.waitingForInput, type: "EXC_BAD_ACCESS", mechanism: "mach")))
        #expect(!SentryAppHangFilter.isIdleMainThread(appHang([])))
        #expect(!SentryAppHangFilter.isIdleMainThread(appHang(Array(Self.waitingForInput.dropLast(4)))))
        #expect(!SentryAppHangFilter.isIdleMainThread(Event(level: .error)))
    }
}
#endif

@MainActor
struct NetworkLossTests {
    @Test func aDroppedConnectionIsNotAFault() {
        #expect(NetworkLoss.matches(URLError(.networkConnectionLost)))
        #expect(NetworkLoss.matches(URLError(.notConnectedToInternet)))
        #expect(NetworkLoss.matches(URLError(.timedOut)))
        #expect(NetworkLoss.matches(StreamTruncatedError()))
    }

    @Test func realFailuresStillCount() {
        #expect(!NetworkLoss.matches(URLError(.badServerResponse)))
        #expect(!NetworkLoss.matches(StreamGenerationError(message: "quota")))
        #expect(!NetworkLoss.matches(ReplyRecoveryFailed(underlying: URLError(.networkConnectionLost))))
    }
}
