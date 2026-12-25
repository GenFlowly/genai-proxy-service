#if canImport(Sentry)
import Foundation
import Sentry

/// Sentry-backed `ErrorReporter`. Installed by `AppObservability.start()` only when
/// a DSN is configured (`AppConfig.sentryDSN`). Crash/exception capture plus manual
/// `capture`/`captureMessage` call sites route here. No DSN → this is never created
/// and the app falls back to `LoggingErrorReporter` (OSLog), so Sentry is fully
/// opt-in via env config and ships disabled by default.
struct SentryReporter: ErrorReporter {
    init(dsn: String, environment: String) {
        let release = Self.release
        let ownServers = [AppConfig.backendBaseURL, AppConfig.encodeAPIURL, AppConfig.supportRequestURL]
        SentrySDK.start { options in
            SentryOptionsBuilder.configure(options, dsn: dsn, environment: environment, release: release, ownServers: ownServers)
        }
    }

    func startReply(vendor: String, model: String) -> ReplyTiming {
        SentryReplyTiming(vendor: vendor, model: model)
    }

    func capture(_ error: Error, context: [String: String]) {
        SentrySDK.capture(error: error) { scope in
            for (key, value) in context { scope.setTag(value: value, key: key) }
        }
    }

    func captureMessage(_ message: String) {
        SentrySDK.capture(message: message)
    }

    private static var release: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
        let bundleId = Bundle.main.bundleIdentifier ?? "com.unbiase.ai"
        return "\(bundleId)@\(version)+\(build)"
    }
}

/// An `ai.reply` transaction, with the time to the first text as an
/// `ai.reply.first_token` child span.
final class SentryReplyTiming: ReplyTiming {
    private let reply: Span
    private var firstTokenSeen = false

    init(vendor: String, model: String) {
        reply = SentrySDK.startTransaction(name: "reply", operation: "ai.reply")
        reply.setData(value: vendor, key: "ai.vendor")
        reply.setData(value: model, key: "ai.model")
    }

    func firstToken() {
        guard !firstTokenSeen else { return }
        firstTokenSeen = true
        let span = reply.startChild(operation: "ai.reply.first_token", description: "first token")
        span.startTimestamp = reply.startTimestamp
        span.finish()
    }

    func finish(error: Error?) {
        reply.finish(status: error == nil ? .ok : .internalError)
    }
}

/// The SDK's options. Network breadcrumbs, request spans, trace headers and failed-request events
/// cover the app's own servers only: a request anywhere else fetches a cited site's favicon or a
/// person's avatar, and its address tells what a reply cited.
nonisolated enum SentryOptionsBuilder {
    static func configure(_ options: Options, dsn: String, environment: String, release: String, ownServers: [URL]) {
        options.dsn = dsn
        options.environment = environment
        options.releaseName = release
        // Crash + unhandled-exception reporting is on by default. Keep PII off
        // (no request bodies / prompts) — content logging is APP_ENV-gated server-side.
        options.sendDefaultPii = false
        options.enableAutoSessionTracking = true
        // Every session: with few users, a sample leaves too little for a p95 or p99.
        options.tracesSampleRate = 1.0
        let own = SentryOwnTraffic(ownServers)
        options.failedRequestTargets = own.targets
        options.tracePropagationTargets = own.targets
        options.beforeBreadcrumb = own.breadcrumb
        options.beforeSendSpan = own.span
        options.beforeSend = { event in SentryAppHangFilter.beforeSend(event).flatMap(own.event) }
    }
}

/// Telemetry about network requests, for the app's own servers only.
nonisolated struct SentryOwnTraffic {
    let targets: [NSRegularExpression]

    init(_ servers: [URL]) {
        targets = SentryFailedRequests.targets(servers)
    }

    func isOwn(_ url: String) -> Bool {
        targets.contains { $0.firstMatch(in: url, range: NSRange(url.startIndex..., in: url)) != nil }
    }

    func breadcrumb(_ breadcrumb: Breadcrumb) -> Breadcrumb? {
        if breadcrumb.category == "http", let url = breadcrumb.data?["url"] as? String, !isOwn(url) { return nil }
        return SentryScrubbing.breadcrumb(breadcrumb)
    }

    func span(_ span: Span) -> Span? {
        guard keepsSpan(operation: span.operation, description: span.spanDescription, data: span.data) else { return nil }
        return SentryScrubbing.span(span)
    }

    /// A request span names its URL in its data and, after the method, in its description.
    func keepsSpan(operation: String, description: String?, data: [String: Any]) -> Bool {
        guard operation == "http.client" else { return true }
        return isOwn(data["url"] as? String ?? description?.split(separator: " ").last.map(String.init) ?? "")
    }

    func event(_ event: Event) -> Event? {
        if let url = event.request?.url, !isOwn(url) { event.request = nil }
        event.breadcrumbs = event.breadcrumbs?.filter { crumb in
            !(crumb.category == "http" && (crumb.data?["url"] as? String).map { !isOwn($0) } == true)
        }
        return event
    }
}

/// Query strings hold search terms and signed S3 links. SDK 9 keeps them in
/// network breadcrumbs, spans and failed-request events whatever
/// `sendDefaultPii` says. The SDK calls these off the main thread.
nonisolated enum SentryScrubbing {
    static let urlPartKeys = ["http.query", "http.fragment"]

    static func breadcrumb(_ breadcrumb: Breadcrumb) -> Breadcrumb? {
        for key in urlPartKeys { breadcrumb.setData(value: nil, key: key) }
        return breadcrumb
    }

    static func span(_ span: Span) -> Span? {
        for key in urlPartKeys { span.removeData(key: key) }
        return span
    }

    static func event(_ event: Event) -> Event? {
        event.request?.queryString = nil
        event.request?.fragment = nil
        // An NSError carries its failing URL (NSErrorFailingURLKey) into the exception text
        // and the "user info" context.
        event.exceptions?.forEach { exception in exception.value = exception.value.map(stripQueries) }
        if var userInfo = event.context?["user info"] {
            for (key, value) in userInfo {
                if let text = value as? String { userInfo[key] = stripQueries(text) }
            }
            event.context?["user info"] = userInfo
        }
        return event
    }

    /// A query runs to whitespace, a quote, or a comma that ends the URL in NSError text.
    private static let urlQuery = try! NSRegularExpression(pattern: #"(https?://[^\s?#"'<>]+)[?#](?:[^\s"'<>,]|,(?!\s|$))*"#)

    /// Every URL in [text] cut to its scheme, host and path.
    static func stripQueries(_ text: String) -> String {
        urlQuery.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "$1")
    }
}

/// SDK 9 reports a 5xx from any host as an error, such as a cited site's favicon
/// while that site is down. Only our own servers' failures are the app's.
nonisolated enum SentryFailedRequests {
    /// One pattern per URL's origin, so a lookalike host such as
    /// `api.genflowly.com.example.org` doesn't match.
    static func targets(_ urls: [URL]) -> [NSRegularExpression] {
        urls.compactMap { url in
            guard let scheme = url.scheme, let host = url.host else { return nil }
            let origin = "\(scheme)://\(host)" + (url.port.map { ":\($0)" } ?? "")
            let pattern = "^" + NSRegularExpression.escapedPattern(for: origin) + "(?:[/?#]|$)"
            return try? NSRegularExpression(pattern: pattern, options: .caseInsensitive)
        }
    }
}

/// SDK 9's app hang tracker also reports a hang when no frame was drawn while the
/// main thread sat idle in its run loop, as when iOS stops scheduling the app around
/// a suspension; the duration then counts the time the app was frozen. Sentry won't
/// fix this in SDK 9 (sentry-cocoa #9205, #9329). Such an event's main thread holds
/// nothing above `GSEventRunModal` but the run loop waiting in the kernel. A hang
/// with any other code on the main thread is still reported. On device, frames
/// carry their image path but no symbol.
nonisolated enum SentryAppHangFilter {
    private static let runLoopWait: Set<String> = ["CoreFoundation", "libsystem_kernel.dylib"]

    static func beforeSend(_ event: Event) -> Event? {
        isIdleMainThread(event) ? nil : SentryScrubbing.event(event)
    }

    static func isIdleMainThread(_ event: Event) -> Bool {
        guard let exception = event.exceptions?.first,
              exception.mechanism?.type == "AppHang",
              let frames = exception.stacktrace?.frames else { return false }
        // Oldest frame first.
        let images = frames.map { $0.package.map { ($0 as NSString).lastPathComponent } ?? "" }
        guard let runModal = images.lastIndex(of: "GraphicsServices"),
              images.last == "libsystem_kernel.dylib" else { return false }
        return images[(runModal + 1)...].allSatisfy(runLoopWait.contains)
    }
}
#endif
