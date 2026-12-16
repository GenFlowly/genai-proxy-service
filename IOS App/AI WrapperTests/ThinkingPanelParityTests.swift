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

    // MARK: UA-228

    @Test func tilesAreWhiteCardsWithStatTilesPaddingAndType() {
        #expect(ActivityTile.gridGap == 12)
        #expect(ActivityTile.padding == EdgeInsets(top: 12, leading: 14, bottom: 12, trailing: 14))
        #expect(ActivityTile.borderWidth == 1)
        #expect(ActivityTile.cornerRadius == 8)
        #expect(ActivityTile.fill == AppTheme.surface)
        func hex(_ color: UIColor, _ style: UIUserInterfaceStyle) -> String {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            color.resolvedColor(with: UITraitCollection(userInterfaceStyle: style)).getRed(&r, green: &g, blue: &b, alpha: &a)
            return String(format: "#%02x%02x%02x", Int((r * 255).rounded()), Int((g * 255).rounded()), Int((b * 255).rounded()))
        }
        #expect(hex(AppTheme.UI.surface, .light) == "#ffffff")
        #expect(hex(AppTheme.UI.surface, .dark) == "#2c2c2e")
        #expect(abs(ActivityTile.labelLineHeight - 15.95) < 0.001)
        #expect(abs(ActivityTile.subLineHeight - 17.4) < 0.001)
    }

    @Test func aTileIsAsTallAsTheWebsOne() {
        // 1 border + 12 padding + label 15.9375 (11 × 1.45 in layout units) + 2 gap + value 25 + 12 + 1.
        let tile = ActivityTile(label: "Time", value: "4.1s", sub: nil, identifier: "tile")
        #expect(abs(height(tile, width: 181) - 68.9375) < 0.5)
        let withSub = ActivityTile(label: "Sources", value: "6", sub: "2 cited", identifier: "tile")
        #expect(abs(height(withSub, width: 181) - (68.9375 + 2 + 17.390625)) < 0.5)
    }

    // MARK: UA-229

    @Test func aLabelWithoutChipsIs16TallAndWithChips20() {
        #expect(SectionLabel<EmptyView>.textPadding(hasChips: false) == 0)
        #expect(SectionLabel<EmptyView>.textPadding(hasChips: true) == 2)
        #expect(abs(height(SectionLabel(text: "Recalled"), width: 300) - 16) < 0.01)
        #expect(abs(height(SectionLabel(text: "Your answer"), width: 300) - 16) < 0.01)
        let chips = [(key: "question", label: "your question", to: false)]
        #expect(abs(height(SectionLabel(text: "Prompt", chips: chips), width: 300) - 20) < 0.01)
    }
}
