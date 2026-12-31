import Foundation
import Testing
import UIKit
import WebKit
@testable import AI_Wrapper

/// Math is typeset by KaTeX, as on the web, so the LaTeX models write renders on iOS too (UA-935).
@MainActor
struct KaTeXRendererTests {
    private struct Timeout: Error {}

    /// The display formula that showed as red source on iOS (UA-935): SwiftMath has no `\dots`.
    static let attention = #"\text{out}_i = \text{softmax}\!\left(\frac{q_i [k_1 \dots k_i]^\top}{\sqrt{d_k}}\right)[v_1 \dots v_i]"#

    /// KaTeX renders in a web view; a cold one on a CI simulator can take several seconds, and a
    /// test beside this one may sign out, which drops the queue.
    private func settled(_ latex: String, fontSize: CGFloat = 19.36, display: Bool) async throws -> KaTeXRenderer.Result {
        for _ in 0..<300 {
            let result = KaTeXRenderer.shared.render(latex: latex, fontSize: fontSize, display: display)
            if case .pending = result {
                try await Task.sleep(nanoseconds: 100_000_000)
                continue
            }
            return result
        }
        throw Timeout()
    }

    private func rendered(_ latex: String, display: Bool) async throws -> UIImage {
        guard case .image(let image) = try await settled(latex, display: display) else {
            Issue.record("KaTeX couldn't render \(latex)")
            throw Timeout()
        }
        return image
    }

    private func attachments(_ segments: [MarkdownSegment]) -> [NSTextAttachment] {
        var found: [NSTextAttachment] = []
        for case .text(_, let text, _, _) in segments {
            text.enumerateAttribute(.attachment, in: NSRange(location: 0, length: text.length)) { value, _, _ in
                if let attachment = value as? NSTextAttachment { found.append(attachment) }
            }
        }
        return found
    }

    @Test func theFormulaSwiftMathCantParseRenders() async throws {
        #expect(MathRenderer.image(latex: Self.attention, fontSize: 19.36, display: true, color: .black) == nil)
        let image = try await rendered(Self.attention, display: true)
        #expect(image.size.width > 200)
        #expect(image.size.height > 30)
        #expect(image.baselineOffsetFromBottom != nil)
    }

    @Test func otherCommandsSwiftMathRejectsRender() async throws {
        for latex in [#"\mathrm{KL}\big(p \,\|\, q\big) + \dfrac{1}{2}"#, #"\operatorname{softmax}(z) \implies \lVert x \rVert"#, #"\boxed{a \bmod b}"#] {
            let image = try await rendered(latex, display: true)
            #expect(image.size.width > 60, "\(latex)")
        }
    }

    @Test func unicodeSymbolsAreDrawn() async throws {
        let letters = try await rendered("x y", display: false)
        let symbols = try await rendered("x ≤ y → α", display: false)
        #expect(symbols.size.width > letters.size.width + 20)
    }

    /// Broken LaTeX goes to the existing fallback instead of KaTeX's own error text.
    @Test func latexKaTeXCantParseFails() async throws {
        guard case .failed = try await settled(#"\frac{a"#, display: true) else {
            Issue.record("expected a failure")
            return
        }
    }

    @Test func textWithoutMathIsNeverRebuilt() {
        MarkdownParser.withOwnCache {
            let first = MarkdownParser.segments(for: "Plain **text** with no math.", mathRevision: 0)
            let later = MarkdownParser.segments(for: "Plain **text** with no math.", mathRevision: 7)
            guard case .text(_, let a, _, _) = first.first, case .text(_, let b, _, _) = later.first else {
                Issue.record("expected text")
                return
            }
            #expect(a === b)
        }
    }

    /// `\operatorname` is beyond SwiftMath, so the formula is a gap until KaTeX has drawn it, and
    /// the text is built again with KaTeX's rendering, a template the text colour tints.
    @Test func inlineMathIsBuiltAgainOnceKaTeXIsReady() async throws {
        let markdown = "Short form: $$p = \\operatorname{softmax}(z / T_{\\mathrm{rebuild}})$$ here."
        let options = MarkdownParser.Options(turnTextSize: 16, reader: true)
        try await MarkdownParser.withOwnCache {
            let start = KaTeXRenderer.shared.revision
            #expect(attachments(MarkdownParser.segments(for: markdown, options: options, mathRevision: start)).isEmpty)
            var ready: [NSTextAttachment] = []
            for _ in 0..<300 {
                ready = attachments(MarkdownParser.segments(for: markdown, options: options, mathRevision: KaTeXRenderer.shared.revision))
                if !ready.isEmpty { break }
                try await Task.sleep(nanoseconds: 100_000_000)
            }
            let attachment = try #require(ready.first)
            #expect(KaTeXRenderer.shared.revision != start)
            #expect(attachment.image?.renderingMode == .alwaysTemplate)
            #expect(attachment.image?.baselineOffsetFromBottom != nil)
        }
    }

    /// A page that walks its window's views (`PagedOutlineTests`) must never find KaTeX's web view.
    @Test func theWebViewStaysOutOfTheAppsWindows() async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        KaTeXRenderer.shared.clear()
        _ = try await rendered(#"x^{\mathrm{own\,window}}"#, display: false)
        func webViews(_ view: UIView) -> Int { (view is WKWebView ? 1 : 0) + view.subviews.map(webViews).reduce(0, +) }
        for appWindow in scene.windows where appWindow.windowLevel >= .normal {
            #expect(webViews(appWindow) == 0)
        }
    }

    @Test func signingOutDropsRenderedFormulas() async throws {
        let latex = #"\sum_{n=1}^{\infty} \frac{1}{n^{2}} \cdot \mathrm{signout}"#
        _ = try await rendered(latex, display: false)
        MathRenderer.clearCache()
        guard case .pending = KaTeXRenderer.shared.render(latex: latex, fontSize: 19.36, display: false) else {
            Issue.record("the formula outlived sign-out")
            return
        }
    }
}
