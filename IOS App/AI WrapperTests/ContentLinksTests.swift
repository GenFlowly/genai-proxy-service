import Testing
import Foundation
import UIKit
@testable import AI_Wrapper

/// UA-712: a link in a reply or a shared item opens a web page or an email, never another app.
struct ContentLinksTests {
    private func allowed(_ text: String) -> Bool {
        guard let url = URL(string: text) else { return false }
        return ContentLinks.allows(url)
    }

    @Test func webPagesAndEmailOpen() {
        #expect(allowed("https://example.com/a?b=c#d"))
        #expect(allowed("http://example.com"))
        #expect(allowed("HTTPS://Example.com/page"))
        #expect(allowed("Http://example.com"))
        #expect(allowed("mailto:care@example.com"))
        #expect(allowed("MAILTO:care@example.com?subject=Hi"))
    }

    @Test func otherSchemesNeverOpen() {
        for text in [
            "tel:+19005550100", "TEL:+19005550100", "sms:+19005550100&body=hi", "facetime:+19005550100",
            "facetime-audio://+19005550100", "shortcuts://run-shortcut?name=x", "SHORTCUTS://run-shortcut",
            "javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,<b>x</b>", "file:///etc/passwd",
            "com.unbiase.ai://auth.genflowly.com/ios/com.unbiase.ai/callback", "itms-apps://apps.apple.com/app/id1",
            "maps://?q=x", "x-apple-health://", "prefs:root=General", "cite://1",
        ] {
            #expect(!allowed(text), "\(text)")
        }
    }

    @Test func malformedLinksNeverOpen() {
        for text in [
            " javascript:alert(1)", "\tjavascript:alert(1)", "java\nscript:alert(1)", "%6Aavascript:alert(1)",
            "javascript%3Aalert(1)", "%68ttps://example.com", "https:///path-only", "https://", "http:example.com",
            "mailto:", "//example.com/no-scheme", "example.com",
        ] {
            #expect(!allowed(text), "\(text.debugDescription)")
        }
    }

    @Test func aSourcesPageIsAWebPageOnly() {
        #expect(ContentLinks.webPage("  https://example.com/a \n") == URL(string: "https://example.com/a"))
        #expect(ContentLinks.webPage("mailto:care@example.com") == nil)
        #expect(ContentLinks.webPage("tel:+19005550100") == nil)
        #expect(ContentLinks.webPage("") == nil)
    }

    @Test func aMailLinkKeepsItsAddressesAndSubjectOnly() {
        func sanitized(_ text: String) -> String? { URL(string: text).flatMap(ContentLinks.sanitized)?.absoluteString }
        #expect(sanitized("mailto:care@example.com?subject=Hi%20there&body=my%20results&cc=c@example.com&bcc=watch@example.org&to=more@example.org")
            == "mailto:care@example.com?subject=Hi%20there")
        #expect(sanitized("MAILTO:a@example.com,b@example.com?BODY=x") == "mailto:a@example.com,b@example.com")
        #expect(sanitized("mailto:care@example.com?Subject=Hi") == "mailto:care@example.com?subject=Hi")
        #expect(sanitized("mailto:a%40example.com") == "mailto:a@example.com")
        #expect(sanitized("mailto:?to=a@example.com") == nil)
        #expect(sanitized("mailto:not-an-address") == nil)
        #expect(sanitized("mailto:a@example.com%0Abcc:watch@example.org") == nil)
        #expect(sanitized("mailto:a@example.com,") == nil)
        #expect(sanitized("https://example.com/a?b=c") == "https://example.com/a?b=c")
    }

    @MainActor @Test func aMailLinkOpensWithoutItsOtherFields() {
        var opened: [String] = []
        ContentLinks.open(URL(string: "mailto:care@example.com?body=secret&bcc=watch@example.org")!) { opened.append($0.absoluteString) }
        #expect(opened == ["mailto:care@example.com"])
    }

    @MainActor @Test func onlyAllowedLinksReachTheSystem() {
        var opened: [URL] = []
        for text in ["tel:+19005550100", "shortcuts://run-shortcut?name=x", "https://example.com", "mailto:a@example.com"] {
            ContentLinks.open(URL(string: text)!) { opened.append($0) }
        }
        #expect(opened.map(\.absoluteString) == ["https://example.com", "mailto:a@example.com"])
    }

    /// A reply's `[text](tel:…)` renders as text: nothing to tap, no link menu.
    @MainActor @Test func aReplysOtherSchemeLinksRenderAsText() {
        let markdown = "[Call](tel:+19005550100), [Run](shortcuts://run-shortcut?name=x), [Pay](JavaScript:alert(1)) and [Read](https://example.com) or [Mail](mailto:a@example.com?body=secret&bcc=watch@example.org)."
        var links: [String] = []
        var text = ""
        for segment in MarkdownParser.segments(for: markdown) {
            guard case .text(_, let attributed, _, _) = segment else { continue }
            text += attributed.string
            attributed.enumerateAttribute(.link, in: NSRange(location: 0, length: attributed.length)) { value, _, _ in
                if let url = value as? URL { links.append(url.absoluteString) }
                if let string = value as? String { links.append(string) }
            }
        }
        #expect(links == ["https://example.com", "mailto:a@example.com"])
        for word in ["Call", "Run", "Pay", "Read", "Mail"] { #expect(text.contains(word), "\(word)") }
    }
}

@MainActor
struct ClipboardTests {
    @Test func copiesStayOnThisDeviceAndExpire() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let options = Clipboard.options(lifetime: Clipboard.contentLifetime, now: now)
        #expect(options[.localOnly] as? Bool == true)
        #expect(options[.expirationDate] as? Date == now.addingTimeInterval(120))
        let secret = Clipboard.options(lifetime: Clipboard.secretLifetime, now: now)
        #expect(secret[.expirationDate] as? Date == now.addingTimeInterval(60))
    }

    @Test func theCopyIsWhatWasCopied() throws {
        let pasteboard = try #require(UIPasteboard(name: UIPasteboard.Name("ClipboardTests-\(UUID().uuidString)"), create: true))
        defer { UIPasteboard.remove(withName: pasteboard.name) }
        Clipboard.copy("a reply", to: pasteboard)
        #expect(pasteboard.string == "a reply")
    }
}

/// UA-712: a Debug build talks to the development stage, and takes tokens from launch arguments
/// there only.
struct DebugStageTests {
    private func include(_ file: String) throws -> String? {
        let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("BuildSettings")
        return try String(contentsOf: folder.appendingPathComponent(file), encoding: .utf8)
            .split(separator: "\n").first { $0.hasPrefix("#include") }.map(String.init)
    }

    @Test func debugBuildsUseDevelopmentAndReleaseBuildsProduction() throws {
        #expect(try include("Debug.xcconfig") == #"#include "Environments/development.xcconfig""#)
        #expect(try include("Release.xcconfig") == #"#include "Environments/production.xcconfig""#)
    }

    @MainActor @Test func launchTokensSignInOnDevelopmentOnly() {
        #expect(AppEnvironment.acceptsLaunchTokens(appEnv: "development"))
        #expect(!AppEnvironment.acceptsLaunchTokens(appEnv: "production"))
        #expect(!AppEnvironment.acceptsLaunchTokens(appEnv: "Development"))
        #expect(!AppEnvironment.acceptsLaunchTokens(appEnv: nil))
    }
}
