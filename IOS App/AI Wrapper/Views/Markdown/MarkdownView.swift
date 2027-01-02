import SwiftUI

/// Renders markdown the way the web's TextContainer does (react-markdown + remark-gfm
/// + remark-math + rehype-highlight), using `MarkdownParser`'s measured CSS metrics.
struct MarkdownView: View {
    let text: String
    var options = MarkdownParser.Options()
    var onSelectionChange: ((String?) -> Void)?

    @State private var width: CGFloat = 0
    @State private var parts = 1
    @State private var shown = Shown()
    @Environment(\.longTexts) private var longTexts
    @ObservedObject private var katex = KaTeXRenderer.shared

    /// A text that has been whole stays so: what a reply writes shows at once.
    private final class Shown { var isWhole = false }

    /// At least this much of a long text, in points, goes on the page at first: more than any page is tall.
    /// Each further part is smaller, with frames in between, so that the phone goes on answering.
    private static let firstPart: CGFloat = 1_500
    private static let nextPart: CGFloat = 600

    /// How many segments the first `parts` parts hold.
    static func count(of segments: [MarkdownSegment], inParts parts: Int) -> Int {
        var left = firstPart + CGFloat(parts - 1) * nextPart
        for (index, segment) in segments.enumerated() {
            guard left > 0 else { return index }
            left -= segment.leastHeight
        }
        return segments.count
    }

    var body: some View {
        let all = MarkdownParser.segments(for: text, options: options, mathRevision: katex.revision)
        let count = longTexts == nil || shown.isWhole ? all.count : Self.count(of: all, inParts: parts)
        let _ = { if count == all.count { shown.isWhole = true } }()
        let segments = all.prefix(count)
        let typography = MarkdownParser.Typography(options)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(segments) { segment in
                switch segment {
                case .text(_, let attributed, let marginTop, let marginBottom):
                    MarkdownTextView(attributedText: attributed, onSelectionChange: onSelectionChange).equatable()
                        .padding(.horizontal, -MarkdownParser.hangingInset)
                        .padding(.top, marginTop)
                        .padding(.bottom, marginBottom)
                case .code(_, let language, let code, let top, let bottom):
                    CodeBlockView(language: language, code: code, lineHeight: 15.2 * typography.lineHeight)
                        .padding(.top, top)
                        .padding(.bottom, bottom)
                case .table(_, let table, let top, let bottom):
                    MarkdownTableView(table: table, containerWidth: width, onSelectionChange: onSelectionChange)
                        .padding(.top, top)
                        .padding(.bottom, bottom)
                case .math(_, let latex, let top, let bottom):
                    MathBlockView(latex: latex, onBand: typography.reader)
                        .padding(.top, top)
                        .padding(.bottom, bottom)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .task(id: count < all.count) {
            guard count < all.count, let longTexts else { return }
            longTexts.began()
            defer { longTexts.ended() }
            while !shown.isWhole, !Task.isCancelled {
                // The first sleep can pass while a part is being laid out, the second can't.
                for _ in 0..<2 { try? await Task.sleep(for: .milliseconds(16)) }
                parts += 1
            }
        }
    }
}

extension MarkdownSegment {
    /// What it takes on the widest page at least.
    var leastHeight: CGFloat {
        switch self {
        case .text(_, let attributed, _, _): max(1, CGFloat(attributed.length) / 120) * 20
        case .code(_, _, let code, _, _): CGFloat(code.split(separator: "\n", omittingEmptySubsequences: false).count) * 20
        case .table(_, let table, _, _): CGFloat(table.rows.count + 1) * 20
        case .math: 20
        }
    }
}

// MARK: - Code block

/// `pre`: bg secondary (dark) / tertiary (light), 1pt border, radius 6, padding 16/24,
/// 14.4pt, scrolling horizontally; `code.hljs`: block, padding 1em (15.2), 15.2 on the
/// text's line height (25.84 in a card, 23.56 in a turn).
/// Copy button: CopyToClipboard sm secondary pinned 8pt from the top-right corner.
struct CodeBlockView: View {
    var language: String?
    var code: String
    var lineHeight: CGFloat = 25.84
    @Environment(\.colorScheme) private var colorScheme
    @State private var highlighted: AttributedString?

    var body: some View {
        // `code` is the block that scrolls, so long lines clip at the `pre`'s padding.
        ScrollView(.horizontal, showsIndicators: false) {
            codeText
                .fixedSize(horizontal: true, vertical: false)
                .padding(LayoutUnit.truncating(15.2))
                .textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 25)
        .padding(.vertical, 17)
        .background(AppTheme.codeSurface)
        .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
        .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
        .overlay(alignment: .topTrailing) {
            CopyToClipboardButton(content: code, accessibilityLabel: L("common.textContainer.copyCode"))
                .padding(8)
        }
        .task(id: code + (colorScheme == .dark ? "·d" : "·l")) {
            highlighted = SyntaxHighlighter.highlight(code, language: language, dark: colorScheme == .dark)
        }
    }

    private var codeText: some View {
        let chunks = Self.chunks(highlighted ?? plain, lineHeight: lineHeight)
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(chunks.enumerated()), id: \.offset) { _, chunk in
                Text(chunk).webText(mono: 15.2, lineHeight: lineHeight)
            }
        }
    }

    private var plain: AttributedString {
        var text = AttributedString(code)
        text.foregroundColor = colorScheme == .dark ? Color(hex: "#C9D1D9") : Color(hex: "#24292E")
        return text
    }

    /// Each `Text` draws into a single layer that is as wide as its longest line, and iOS leaves a
    /// layer blank once it passes about 0.25 billion pixels. So the lines are stacked in several
    /// `Text`s, each kept well under that area and a few screens tall.
    private static let maxChunkArea: CGFloat = 4_000_000
    private static let maxChunkHeight: CGFloat = 2_000

    static func chunks(_ text: AttributedString, lineHeight: CGFloat) -> [AttributedString] {
        let advance = ("0" as NSString).size(withAttributes: [.font: DSFont.uiMono(15.2)]).width
        let chars = text.characters
        var lines: [AttributedString] = []
        var start = chars.startIndex
        var index = start
        while index < chars.endIndex {
            if chars[index].isNewline {
                lines.append(AttributedString(text[start..<index]))
                start = chars.index(after: index)
            }
            index = chars.index(after: index)
        }
        lines.append(AttributedString(text[start..<chars.endIndex]))

        var chunks: [AttributedString] = []
        var current: [AttributedString] = []
        var widest: CGFloat = 0
        func flush() {
            guard !current.isEmpty else { return }
            var chunk = current[0]
            for line in current.dropFirst() {
                chunk.append(AttributedString("\n"))
                chunk.append(line)
            }
            chunks.append(chunk)
            current = []
            widest = 0
        }
        for line in lines {
            let width = CGFloat(line.characters.reduce(0) { $0 + ($1 == "\t" ? 8 : 1) }) * advance
            let height = CGFloat(current.count + 1) * lineHeight
            if height > maxChunkHeight || max(widest, width) * height > maxChunkArea { flush() }
            current.append(line)
            widest = max(widest, width)
        }
        flush()
        return chunks
    }
}

// MARK: - Table

/// GFM tables. 1–2 columns stay a grid with wrapping cells; 3–4 columns restack into
/// cards at ≤500pt of container width and 5+ at ≤760pt (`data-stack` late/early).
struct MarkdownTableView: View {
    let table: MarkdownTable
    let containerWidth: CGFloat
    var onSelectionChange: ((String?) -> Void)?

    private var isStacked: Bool {
        let columns = table.columnCount
        if columns >= 5 { return containerWidth <= 760 }
        if columns >= 3 { return containerWidth <= 500 }
        return false
    }

    var body: some View {
        if isStacked { stacked } else { grid }
    }

    // MARK: Stacked cards

    /// `border-collapse: separate`: the default 2pt spacing surrounds the rows' block, and
    /// each `td { display: table }` spaces its label and value cells the same way.
    private static let spacing: CGFloat = 2

    private var stacked: some View {
        VStack(spacing: 12) {
            ForEach(Array(table.stackedRows.enumerated()), id: \.offset) { _, row in
                VStack(spacing: 0) {
                    ForEach(Array(row.enumerated()), id: \.offset) { index, cell in
                        stackedCell(label: table.labels[index], value: cell)
                        if index < row.count - 1 {
                            Rectangle().fill(AppTheme.border).frame(height: 1)
                        }
                    }
                }
                .padding(1)
                .background(AppTheme.background)
                .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
                .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
            }
        }
        .padding(Self.spacing)
    }

    /// The `::before` label cell is 38% of what the spacing leaves, its padding included.
    private func stackedCell(label: NSAttributedString, value: NSAttributedString) -> some View {
        let spacing = Self.spacing
        let cardContent = containerWidth - spacing * 2 - 2 - table.paddingX * 2
        let hasLabel = label.length > 0
        let cells = max(cardContent - spacing * (hasLabel ? 3 : 2), 0)
        let labelWidth = hasLabel ? cells * 0.38 : 0
        return HStack(alignment: .top, spacing: spacing) {
            if hasLabel {
                MarkdownTextView(attributedText: label, onSelectionChange: onSelectionChange).equatable()
                    .padding(.trailing, table.paddingX)
                    .frame(width: labelWidth, alignment: .leading)
            }
            MarkdownTextView(attributedText: value, onSelectionChange: onSelectionChange).equatable()
                .frame(width: cells - labelWidth, alignment: .leading)
        }
        .padding(.horizontal, table.paddingX + spacing)
        .padding(.vertical, table.paddingY + spacing)
    }

    // MARK: Grid

    @ViewBuilder private var grid: some View {
        let widths = table.columnWidths(available: containerWidth)
        if widths.reduce(0, +) + MarkdownTable.collapsedBorder > containerWidth {
            ScrollView(.horizontal, showsIndicators: false) { gridBody(widths) }
        } else {
            gridBody(widths).frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// `border-collapse: collapse`: borders sit centered on the grid lines, so the table box
    /// holds half of the outer ones and each cell half of the ones around it.
    @ViewBuilder private func gridBody(_ widths: [CGFloat]) -> some View {
        if table.ruled { ruledBody(widths) } else { borderedBody(widths) }
    }

    /// The reading setting: a rule under each row, a heavier one under the header, no fills.
    /// As wide as its columns (`width: max-content`), the rules included.
    private func ruledBody(_ widths: [CGFloat]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ruledRow(table.header, widths: widths, rule: 2, ruleColor: Self.strongRule)
            ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
                ruledRow(row, widths: widths, rule: 1, ruleColor: Self.rule)
            }
        }
    }

    private static let rule = Color(uiColor: AppTheme.UI.textPrimary.withAlphaComponent(0.16))
    private static let strongRule = Color(uiColor: AppTheme.UI.textPrimary.withAlphaComponent(0.32))

    private func ruledRow(_ row: [NSAttributedString], widths: [CGFloat], rule: CGFloat, ruleColor: Color) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .bottom, spacing: 0) {
                ForEach(0..<table.columnCount, id: \.self) { column in
                    MarkdownTextView(attributedText: row[column], onSelectionChange: onSelectionChange).equatable()
                        .padding(.horizontal, table.paddingX)
                        .padding(.vertical, table.paddingY)
                        .frame(width: widths[column], alignment: .leading)
                        .frame(maxHeight: .infinity, alignment: .top)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Rectangle().fill(ruleColor).frame(width: widths.reduce(0, +), height: rule)
        }
    }

    private func borderedBody(_ widths: [CGFloat]) -> some View {
        VStack(spacing: 0) {
            gridRow(table.header, widths: widths, isHeader: true)
            ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
                gridRow(row, widths: widths, isHeader: false)
            }
        }
        .padding(MarkdownTable.collapsedBorder / 2)
    }

    private func gridRow(_ row: [NSAttributedString], widths: [CGFloat], isHeader: Bool) -> some View {
        HStack(spacing: 0) {
            ForEach(0..<table.columnCount, id: \.self) { column in
                MarkdownTextView(attributedText: row[column], onSelectionChange: onSelectionChange).equatable()
                    .padding(.horizontal, MarkdownTable.cellPaddingX + MarkdownTable.collapsedBorder / 2)
                    .padding(.vertical, MarkdownTable.cellPaddingY + MarkdownTable.collapsedBorder / 2)
                    .frame(width: widths[column], alignment: .leading)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .background(isHeader ? AppTheme.surfaceInset : AppTheme.background)
                    .overlay(Rectangle().stroke(AppTheme.border, lineWidth: MarkdownTable.collapsedBorder))
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}
