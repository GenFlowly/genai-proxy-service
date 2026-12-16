import Testing
import SwiftUI
import UIKit
@testable import AI_Wrapper

/// The thinking panel's text, tiles, labels, titles and done checks against the web's computed styles
/// at phone width (UA-227, UA-228, UA-229, UA-230, UA-268).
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

    // MARK: UA-230

    @Test func aLineHoldingOnlySmallerTextKeepsTheBlocksStrut() {
        #expect(WebTextRenderer.strutShift(lineAscent: 14, pointSize: 16) == 2)
        #expect(WebTextRenderer.strutShift(lineAscent: 16, pointSize: 16) == 0)
        #expect(WebTextRenderer.strutShift(lineAscent: 18, pointSize: 16) == 0)
    }

    /// The first row of ink at or below `fromY` (pixels), in an image rendered on a clear background.
    private func firstInkRow(_ image: UIImage, fromY: Int = 0) -> Int? {
        guard let cg = image.cgImage else { return nil }
        let width = cg.width, height = cg.height
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let space = CGColorSpaceCreateDeviceRGB()
        guard let context = CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                      space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.draw(cg, in: CGRect(x: 0, y: 0, width: width, height: height))
        for y in fromY..<height {
            for x in 0..<width where pixels[(y * width + x) * 4 + 3] > 96 { return y }
        }
        return nil
    }

    private func render<V: View>(_ view: V) -> UIImage? {
        let renderer = ImageRenderer(content: view)
        renderer.scale = 3
        return renderer.uiImage
    }

    @Test func aWrappedTitlesSummaryOnlyLineSitsWhereTheWebsDoes() throws {
        // An open step's title: its name bold at 16, then its summary at 14, on 22pt lines. The
        // name fills the first line, so the summary wraps onto a line of its own.
        let name = Text("Wwwwww ").font(DSFont.roboto(16, 600))
        let summary = Text("changed").font(DSFont.roboto(14))
        let title = (name + summary).webText(16, lineHeight: 22).foregroundStyle(.black)
            .frame(width: 110, alignment: .leading).fixedSize(horizontal: false, vertical: true)
        // The same word alone in a 14pt block on a 22pt line: Chrome puts Roboto 14's baseline
        // there where Roboto 16's goes (16pt down), the place a 16pt strut keeps it.
        let alone = Text("changed").webText(14, lineHeight: 22).foregroundStyle(.black)
            .frame(width: 110, alignment: .leading).fixedSize(horizontal: false, vertical: true)
        let titleImage = try #require(render(title))
        let aloneImage = try #require(render(alone))
        #expect(abs(titleImage.size.height - 44) < 0.5)
        let wrapped = try #require(firstInkRow(titleImage, fromY: 22 * 3))
        let reference = try #require(firstInkRow(aloneImage))
        #expect(abs(wrapped - 22 * 3 - reference) <= 1)
    }

    /// An image's pixels as premultiplied RGBA bytes.
    private func pixels(_ image: UIImage) -> (width: Int, height: Int, bytes: [UInt8])? {
        guard let cg = image.cgImage else { return nil }
        let width = cg.width, height = cg.height
        var bytes = [UInt8](repeating: 0, count: width * height * 4)
        guard let context = CGContext(data: &bytes, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.draw(cg, in: CGRect(x: 0, y: 0, width: width, height: height))
        return (width, height, bytes)
    }

    // MARK: UA-268

    @Test func aChecksStrokeScalesWithItsSizeAsLucidesDoes() {
        #expect(CheckMark.strokeWidth(size: 24, lineWidth: 2) == 2)
        #expect(CheckMark.strokeWidth(size: 11, lineWidth: 3) == 1.375)
        #expect(CheckMark.strokeWidth(size: 14, lineWidth: 3) == 1.75)
        #expect(CheckMark.strokeWidth(size: 10, lineWidth: 3) == 1.25)
    }

    @Test func aDrawnCheckIsAsThickAsTheWebs() throws {
        // The web's done marks: a step's dot (11, 3), the panel header (14, 3), a done todo (10, 3).
        for (size, lineWidth, web) in [(CGFloat(11), CGFloat(3), 1.375), (14, 3, 1.75), (10, 3, 1.25)] {
            let image = try #require(render(CheckMark(size: size, lineWidth: lineWidth).foregroundStyle(.black)))
            let (width, _, bytes) = try #require(pixels(image))
            // A pixel row only the long arm crosses (8–8.7 in the 24 grid: below its top cap, above the short
            // arm). It crosses at 45°, so the ink along the row is the stroke width × √2.
            let row = Int(8.5 * size / 24 * 3)
            let ink = (0..<width).reduce(0.0) { $0 + Double(bytes[(row * width + $1) * 4 + 3]) / 255 }
            let stroke = ink / 3 / 2.squareRoot()
            #expect(abs(stroke - web) < 0.08, "size \(size): drawn \(stroke), web \(web)")
        }
    }
}
