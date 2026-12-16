import Testing
import SwiftUI
import UIKit
@testable import AI_Wrapper

/// The thinking panel's text, tiles, labels and titles against the web's computed styles at phone
/// width (UA-227, UA-228, UA-229, UA-230).
@MainActor
struct ThinkingPanelParityTests {
    private func firstText(_ markdown: String, _ options: MarkdownParser.Options) throws -> NSAttributedString {
        let segments = MarkdownParser.withOwnCache { MarkdownParser.segments(for: markdown, options: options) }
        guard case .text(_, let text, _, _) = try #require(segments.first) else {
            Issue.record("expected a text segment")
            return NSAttributedString()
        }
        return text
    }

    private func inlineCode(_ text: NSAttributedString) throws -> InlineCodeBox {
        var found: InlineCodeBox?
        text.enumerateAttribute(.mdInlineCode, in: NSRange(location: 0, length: text.length)) { value, _, stop in
            if let box = value as? InlineCodeBox { found = box; stop.pointee = true }
        }
        return try #require(found)
    }

    private func height<V: View>(_ view: V, width: CGFloat) -> CGFloat {
        UIHostingController(rootView: view).sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height
    }

    // MARK: UA-227

    @Test func panelParagraphsHaveNoSpaceBetweenThem() throws {
        let markdown = "I changed `add` in `calc.py`, and nothing else.\n\nThe command printed `5`."
        let panel = try firstText(markdown, PanelMarkdown.options)
        let style = try #require(panel.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
        #expect(style.paragraphSpacing == 0)
        #expect(panel.string.components(separatedBy: "\n").count == 2)
        // The response keeps its own reading gap.
        let response = try firstText(markdown, MarkdownParser.Options(turnTextSize: 16, reader: true))
        let responseStyle = try #require(response.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
        #expect(responseStyle.paragraphSpacing == 24)
    }

    @Test func panelInlineCodeIs15InMenloOnTheBlocks28ptLine() throws {
        let markdown = "Updated `greet.txt` to `Hello, Unbiase`."
        let panel = try inlineCode(try firstText(markdown, PanelMarkdown.options))
        #expect(panel.font.fontName == "Menlo-Regular")
        #expect(abs(panel.font.pointSize - DSFont.scaledSize(15)) < 0.001)
        // Chrome's line holding the code grows by what the code's own 28px line box adds below the
        // serif's baseline.
        let code = WebLineBox(font: panel.font, lineHeight: DSFont.scaledSize(28))
        let text = MarkdownParser.InlineStyle.paragraph.metrics(MarkdownParser.Typography(PanelMarkdown.options))
        #expect(abs(panel.growsLineBelow - max(0, (code.height - code.baseline) - (text.lineHeight - text.baselineFromTop))) < 0.001)
        #expect(panel.growsLineAbove + panel.growsLineBelow > 0)
        // The response's code stays at 15.2.
        let response = try inlineCode(try firstText(markdown, MarkdownParser.Options(turnTextSize: 16, reader: true)))
        #expect(abs(response.font.pointSize - DSFont.scaledSize(15.2)) < 0.001)
    }
}
