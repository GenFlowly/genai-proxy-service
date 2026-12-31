import UIKit

/// Attributes the markdown text view's layout manager draws itself (the parts of
/// the web's CSS boxes NSAttributedString can't express).
extension NSAttributedString.Key {
    static let mdInlineCode = NSAttributedString.Key("md.inlineCode")
    static let mdQuoteBars = NSAttributedString.Key("md.quoteBars")
    static let mdRule = NSAttributedString.Key("md.rule")
    static let mdMarker = NSAttributedString.Key("md.marker")
    static let mdCitation = NSAttributedString.Key("md.citation")
}

/// A list marker drawn in the hanging gutter left of the text (CSS
/// `list-style-position: outside`), so it is never part of a text selection.
final class MarkdownMarker: NSObject {
    enum Kind: Hashable { case disc, circle, square, ordinal(String) }
    let kind: Kind
    let font: UIFont
    let color: UIColor
    let baselineFromTop: CGFloat

    init(kind: Kind, font: UIFont, color: UIColor, baselineFromTop: CGFloat) {
        self.kind = kind
        self.font = font
        self.color = color
        self.baselineFromTop = baselineFromTop
    }

    /// Equal by value, so text that is parsed again compares equal to what a view already shows.
    override func isEqual(_ object: Any?) -> Bool {
        guard let other = object as? MarkdownMarker else { return false }
        return kind == other.kind && font.isEqual(other.font) && color.isEqual(other.color) && baselineFromTop == other.baselineFromTop
    }

    override var hash: Int {
        var hasher = Hasher()
        hasher.combine(kind)
        hasher.combine(baselineFromTop)
        return hasher.finalize()
    }
}

/// One renderable piece of a response: contiguous prose collapses into a single
/// selectable text view; code, tables, images and display math are their own views.
enum MarkdownSegment: Identifiable {
    case text(id: Int, NSAttributedString, marginTop: CGFloat, marginBottom: CGFloat)
    case code(id: Int, language: String?, code: String, marginTop: CGFloat, marginBottom: CGFloat)
    case table(id: Int, MarkdownTable, marginTop: CGFloat, marginBottom: CGFloat)
    case math(id: Int, latex: String, marginTop: CGFloat, marginBottom: CGFloat)

    var id: Int {
        switch self {
        case .text(let id, _, _, _), .code(let id, _, _, _, _), .table(let id, _, _, _),
             .math(let id, _, _, _):
            return id
        }
    }

    func offsettingId(by offset: Int) -> MarkdownSegment {
        switch self {
        case .text(let id, let text, let top, let bottom): return .text(id: id + offset, text, marginTop: top, marginBottom: bottom)
        case .code(let id, let language, let code, let top, let bottom): return .code(id: id + offset, language: language, code: code, marginTop: top, marginBottom: bottom)
        case .table(let id, let table, let top, let bottom): return .table(id: id + offset, table, marginTop: top, marginBottom: bottom)
        case .math(let id, let latex, let top, let bottom): return .math(id: id + offset, latex: latex, marginTop: top, marginBottom: bottom)
        }
    }
}

struct MarkdownTable {
    enum Alignment { case left, center, right }

    /// `padding: 0.55rem 0.8rem`.
    static let cellPaddingX = LayoutUnit.truncating(12.8)
    static let cellPaddingY = LayoutUnit.truncating(8.8)
    /// A collapsed border: half of it belongs to the cell on each side of a grid line.
    static let collapsedBorder: CGFloat = 1
    /// `min-width: 7rem`, on any cell with a run that can wrap anywhere.
    private static let wrapAnywhereFloor: CGFloat = 112
    private static let floorlessColumnCount = 7

    let alignments: [Alignment]
    /// The reading setting's table: rules between rows only (2pt under the header), no fills,
    /// cells padded 9 by 10.
    let ruled: Bool
    let paddingX: CGFloat
    let paddingY: CGFloat
    let header: [NSAttributedString]
    let rows: [[NSAttributedString]]
    /// `data-label`: each column's header as plain text, beside its value once a row restacks.
    let labels: [NSAttributedString]
    /// `rows` for stacked cards, where a value sits beside its label and always reads from the left.
    let stackedRows: [[NSAttributedString]]
    private let minWidths: [CGFloat]
    private let maxWidths: [CGFloat]

    var columnCount: Int { max(alignments.count, header.count) }

    private static let numericCell = /^[+\-−]?[$€£¥₹]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:%|[kKmMbB])?$/
    private static let emptyCell = /^(?:|-|–|—|n\/a)$/.ignoresCase()

    /// The rule for every table in the product: a column of numbers aligns right. The library's
    /// `isNumericColumn` has to give the same answers.
    /// Foundation reports a column with no alignment as `.left`, so an explicit `:---` can only
    /// be told apart in the source: for each table in order, the columns written that way.
    static func explicitLeftColumns(in markdown: String) -> [Set<Int>] {
        var tables: [Set<Int>] = []
        var inFence = false
        for rawLine in markdown.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = rawLine.trimmingCharacters(in: CharacterSet.whitespaces.union(CharacterSet(charactersIn: ">")))
            if line.hasPrefix("```") || line.hasPrefix("~~~") {
                inFence.toggle()
                continue
            }
            guard !inFence, line.contains("|"), line.wholeMatch(of: delimiterRow) != nil else { continue }
            let cells = line.trimmingCharacters(in: CharacterSet(charactersIn: "|"))
                .split(separator: "|", omittingEmptySubsequences: false)
                .map { $0.trimmingCharacters(in: .whitespaces) }
            tables.append(Set(cells.enumerated().compactMap { $1.hasPrefix(":") && !$1.hasSuffix(":") ? $0 : nil }))
        }
        return tables
    }

    private static let delimiterRow = /\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?/

    static func isNumericColumn(_ values: [String]) -> Bool {
        let filled = values
            .map { MarkdownUITextView.withoutLayoutCharacters($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.wholeMatch(of: emptyCell) == nil }
        return !filled.isEmpty && filled.allSatisfy { $0.wholeMatch(of: numericCell) != nil }
    }

    init(alignments: [Alignment], header: [NSAttributedString], rows: [[NSAttributedString]], labels: [NSAttributedString], ruled: Bool = false) {
        self.alignments = alignments
        self.ruled = ruled
        paddingX = ruled ? 10 : Self.cellPaddingX
        paddingY = ruled ? 9 : Self.cellPaddingY
        self.header = header
        self.rows = rows
        self.labels = labels
        // Left whatever aligns the column in the grid: the numeric rule or the markdown's `--:` / `:-:`.
        stackedRows = rows.map { row in
            row.map { cell in
                let aligned = NSMutableAttributedString(attributedString: cell)
                aligned.enumerateAttribute(.paragraphStyle, in: NSRange(location: 0, length: aligned.length)) { value, range, _ in
                    guard let style = (value as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle else { return }
                    style.alignment = .left
                    aligned.addAttribute(.paragraphStyle, value: style, range: range)
                }
                return aligned
            }
        }
        var minWidths = [CGFloat](repeating: 0, count: header.count)
        var maxWidths = minWidths
        let floor = header.count < Self.floorlessColumnCount ? Self.wrapAnywhereFloor : 0
        for row in [header] + rows {
            for (column, cell) in row.enumerated() where column < header.count {
                let widths = Self.intrinsicWidths(of: cell, wrapAnywhereFloor: floor, paddingX: ruled ? 10 : Self.cellPaddingX)
                minWidths[column] = max(minWidths[column], widths.min)
                maxWidths[column] = max(maxWidths[column], widths.max)
            }
        }
        self.minWidths = minWidths
        self.maxWidths = maxWidths
    }

    /// CSS `table-layout: auto` under `width: max-content; max-width: 100%`: every column at its
    /// max-content if that fits, otherwise its min-content plus a share of what's left in
    /// proportion to how much it wanted beyond that. A table that can't shrink enough overflows.
    func columnWidths(available: CGFloat) -> [CGFloat] {
        let target = available - Self.collapsedBorder
        let totalMax = maxWidths.reduce(0, +)
        if totalMax <= target { return maxWidths }
        let totalMin = minWidths.reduce(0, +)
        if totalMin >= target { return minWidths }
        return zip(minWidths, maxWidths).map { $0 + (target - totalMin) * ($1 - $0) / (totalMax - totalMin) }
    }

    private static func intrinsicWidths(of cell: NSAttributedString, wrapAnywhereFloor: CGFloat, paddingX: CGFloat) -> (min: CGFloat, max: CGFloat) {
        let chrome = (paddingX + collapsedBorder / 2) * 2
        guard cell.length > 0 else { return (chrome, chrome) }

        let wrapAnywhere = wrapAnywhereRanges(in: cell)
        let text = cell.string as NSString
        var widest: CGFloat = 0
        func measure(_ range: NSRange) {
            let piece = cell.attributedSubstring(from: range)
            widest = max(widest, LayoutUnit.ceiling(CitationChipBox.layoutWidth(of: piece) ?? piece.size().width))
        }
        var cursor = 0
        for range in wrapAnywhere.rangeView.map({ NSRange(location: $0.lowerBound, length: $0.count) }) + [NSRange(location: text.length, length: 0)] {
            let before = NSRange(location: cursor, length: range.location - cursor)
            for piece in WebLineBreak.unbreakableRanges(in: text.substring(with: before) as NSString) {
                measure(NSRange(location: piece.location + cursor, length: piece.length))
            }
            text.enumerateSubstrings(in: range, options: .byComposedCharacterSequences) { _, character, _, _ in measure(character) }
            cursor = range.upperBound
        }

        let floor = wrapAnywhere.isEmpty ? 0 : wrapAnywhereFloor
        let minimum = max(widest + chrome, floor)
        let full = CitationChipBox.layoutWidth(of: cell)
            ?? cell.boundingRect(with: CGSize(width: 1_000_000, height: 1_000_000), options: [.usesLineFragmentOrigin], context: nil).width
        return (minimum, max(LayoutUnit.ceiling(full) + chrome, minimum))
    }

    /// `:is(code, a, [data-token]) { overflow-wrap: anywhere }`. Code and links end a run.
    private static func wrapAnywhereRanges(in cell: NSAttributedString) -> IndexSet {
        var ranges = IndexSet()
        let full = NSRange(location: 0, length: cell.length)
        cell.enumerateAttributes(in: full) { attributes, range, _ in
            if attributes[.mdInlineCode] != nil || attributes[.link] != nil, let indexes = Range(range) {
                ranges.insert(integersIn: indexes)
            }
        }
        let text = cell.string as NSString
        var start: Int?
        var tokens = IndexSet()
        for index in 0...text.length {
            let endsRun = index == text.length || ranges.contains(index)
                || CharacterSet.whitespacesAndNewlines.contains(Unicode.Scalar(text.character(at: index)) ?? "x")
            if !endsRun {
                if start == nil { start = index }
            } else if let runStart = start {
                let run = MarkdownUITextView.withoutLayoutCharacters(text.substring(with: NSRange(location: runStart, length: index - runStart)))
                if isLongToken(run) { tokens.insert(integersIn: runStart..<index) }
                start = nil
            }
        }
        return ranges.union(tokens)
    }

    private static let tokenMinScalars = 16
    private static let wordTokenMinScalars = 22
    private static let plainWord = try! NSRegularExpression(pattern: "^[^\\p{L}\\p{N}]*[\\p{L}\\p{M}]+(?:['\u{2019}-][\\p{L}\\p{M}]+)*[^\\p{L}\\p{N}]*$")
    private static let camelCase = try! NSRegularExpression(pattern: "\\p{Ll}\\p{Lu}")
    private static let hasLetter = try! NSRegularExpression(pattern: "\\p{L}")
    private static let selfBreaking = try! NSRegularExpression(
        pattern: "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}]+"
    )

    /// `isLongToken`: an unbreakable run the web marks to wrap anywhere, because it's too long
    /// to sit whole on a phone. Identifier-like runs qualify sooner than ordinary words.
    static func isLongToken(_ run: String) -> Bool {
        func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
            regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
        }
        if run.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) }) { return false }
        let length = run.unicodeScalars.count
        if length < tokenMinScalars { return false }
        if matches(selfBreaking, run) {
            let separated = selfBreaking.stringByReplacingMatches(in: run, range: NSRange(location: 0, length: (run as NSString).length), withTemplate: " ")
            return separated.split(separator: " ").contains { isLongToken(String($0)) }
        }
        if length >= wordTokenMinScalars { return true }
        if !matches(hasLetter, run) { return false }
        return !matches(plainWord, run) || matches(camelCase, run)
    }
}

/// Parses markdown with Foundation's GFM parser (cmark-gfm) and lays it out using
/// the exact metrics of the web's TextContainer.module.scss:
/// - `p` 16.8/28.56, margin-bottom 16
/// - `h1` 32 (margin-top 0.125rem in a response), `h2` 24, `h3` 18.72, `h4` 16; all 700,
///   line-height 1.7, margin 24/12; `h5` 13.28, `h6` 10.72 (no margins — only h1–h4 get them)
/// - tight list items 16/27.2, loose ones get the `p` rule; lists have no margin or
///   indent of their own (the reset's `padding: 0`), with markers hanging outside
/// - `blockquote` italic secondary text, 4pt bar + 12pt padding, margin 19.2
/// Adjacent margins collapse like CSS (the larger wins).
enum MarkdownParser {
    /// How far the text view reaches past the text on each side: the page gutter, which list
    /// markers hang into. Anything wider than that runs off the screen on the web too.
    static let hangingInset: CGFloat = 24

    struct Options: Hashable {
        /// Web `Request`: `p:first-of-type::first-letter { text-transform: uppercase }`.
        var capitalizeFirstLetter = false
        /// `.responseWrapper article h1 { margin-top: 0.125rem }`.
        var tightFirstHeading = true
        /// Detail cards: `.markdown ol, ul { padding-left: 1.5rem }`, so markers sit inside the text column.
        var listIndent: CGFloat = 0
        /// A conversation turn (`.article.turn`): text at this size (16 a response, 17 a prompt),
        /// line height 1.55, 12pt between blocks, lists indented 22pt a level with 4pt between
        /// items, and no margin before the first block or after the last.
        var turnTextSize: CGFloat?
        /// The reading setting (the web's ReaderFriendlyTextContainer, phone metrics): text in
        /// Source Serif 4 at 17/28 (a prompt 18/30, weight 500), 24pt between blocks, headings
        /// in the serif at 600 with 36 above and 10 below, tables ruled between rows only, display
        /// math on a band, and `cite://` links drawn as citation chips. Faces and sizes follow the
        /// component library's TextContainer/TYPOGRAPHY.md.
        var reader = false
        /// The thinking panel's text (`.markdown` in the library's Thinking.module.scss) in the reading
        /// setting: no space between paragraphs (the panel's `.panel.panel.panel p { margin: 0 }` wins
        /// over `.markdown p`), and inline code at 15 on the block's 28pt line.
        var panel = false
    }

    /// The metrics a document is laid out with: the card's (the rules above) or a turn's.
    struct Typography {
        let paragraphSize: CGFloat
        let listItemSize: CGFloat
        /// `h1`–`h6` are 2, 1.5, 1.17, 1, 0.83 and 0.67em of it.
        let headingBase: CGFloat
        let lineHeight: CGFloat
        let blockGap: CGFloat
        let listItemGap: CGFloat
        /// Below a list that isn't inside another one.
        let listGap: CGFloat
        let listIndent: CGFloat
        /// A nested list adds its own indent (a turn's `padding-left` per list).
        let nestsListIndent: Bool
        let trimsEdges: Bool
        /// See `Options.reader`.
        let reader: Bool
        /// Below a paragraph.
        let paragraphGap: CGFloat
        let inlineCodeSize: CGFloat
        /// Inline code's own line height, a length; nil when it scales by `lineHeight`.
        let inlineCodeLineHeight: CGFloat?
        let bodyWeight: CGFloat
        /// A blockquote's own margins (`margin: 1.2rem 0`; the reading setting's `0 0 gap`).
        let quoteMarginTop: CGFloat
        let quoteMarginBottom: CGFloat

        init(_ options: Options) {
            reader = options.reader
            let panel = options.reader && options.panel
            inlineCodeSize = panel ? 15 : 15.2
            inlineCodeLineHeight = panel ? 28 : nil
            if options.reader {
                let prompt = (options.turnTextSize ?? 0) >= 17
                paragraphSize = prompt ? 18 : 17
                listItemSize = paragraphSize
                headingBase = paragraphSize
                lineHeight = prompt ? 30.0 / 18 : 28.0 / 17
                bodyWeight = prompt ? 500 : 400
                blockGap = 24
                listItemGap = 6
                listGap = 24
                listIndent = 22
                nestsListIndent = true
                trimsEdges = true
                quoteMarginTop = 0
                quoteMarginBottom = 24
                paragraphGap = panel ? 0 : blockGap
                return
            }
            bodyWeight = 400
            quoteMarginTop = LayoutUnit.truncating(19.2)
            quoteMarginBottom = LayoutUnit.truncating(19.2)
            if let size = options.turnTextSize {
                paragraphSize = size
                listItemSize = size
                headingBase = size
                lineHeight = 1.55
                blockGap = 12
                listItemGap = 4
                listGap = 12
                listIndent = 22
                nestsListIndent = true
                trimsEdges = true
            } else {
                paragraphSize = 16.8
                listItemSize = 16
                headingBase = 16
                lineHeight = 1.7
                blockGap = 16
                listItemGap = 0
                listGap = 0
                listIndent = options.listIndent
                nestsListIndent = false
                trimsEdges = false
            }
            paragraphGap = blockGap
        }

        static let card = Typography(Options())
    }

    /// NSCache is thread-safe, but iOS doesn't mark it Sendable.
    private final class Cache: @unchecked Sendable {
        let entries = NSCache<NSString, Box>()
        init() { entries.countLimit = 200 }
    }

    /// Parsing reads and fills this cache. A test that checks what comes back from it parses
    /// inside `withOwnCache`, so the tests running beside it can't clear or evict its entries.
    @TaskLocal private static var cache = Cache()

    static func clearCache() { cache.entries.removeAllObjects() }

    static func withOwnCache<T>(_ body: () throws -> T) rethrows -> T {
        try $cache.withValue(Cache(), operation: body)
    }

    static func withOwnCache<T>(_ body: () async throws -> T) async rethrows -> T {
        try await $cache.withValue(Cache(), operation: body)
    }

    private final class Box {
        let segments: [MarkdownSegment]
        /// The `KaTeXRenderer.revision` the text was built at, when an inline formula in it is a
        /// stand-in for one KaTeX hadn't drawn yet.
        let awaitsMathAt: Int?
        init(_ s: [MarkdownSegment], awaitsMathAt: Int?) {
            segments = s
            self.awaitsMathAt = awaitsMathAt
        }
    }

    /// What an image with no alt text shows as its link: where it is, without the query.
    static func imageLinkText(_ url: URL) -> String {
        let place = (url.host ?? "") + url.path
        return place.isEmpty ? url.absoluteString : place
    }

    private static let unlabelledImage = try! NSRegularExpression(pattern: #"!\[\]\(<?([^)\s>]+)>?"#)

    /// An image with no alt text has no characters to make a link of, so it gets its place as
    /// its alt text. Code is left as written.
    static func labellingImages(_ markdown: String) -> String {
        guard markdown.contains("![]") else { return markdown }
        var inFence = false
        return markdown.components(separatedBy: "\n").map { line -> String in
            if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") { inFence.toggle(); return line }
            guard !inFence, line.contains("![]") else { return line }
            return line.components(separatedBy: "`").enumerated().map { index, part -> String in
                guard index % 2 == 0 else { return part }
                let text = part as NSString
                var out = part
                for match in unlabelledImage.matches(in: part, range: NSRange(location: 0, length: text.length)).reversed() {
                    let address = text.substring(with: match.range(at: 1))
                    let label = URL(string: address).map(imageLinkText) ?? address
                    out = (out as NSString).replacingCharacters(in: NSRange(location: match.range.location + 2, length: 0), with: label)
                }
                return out
            }.joined(separator: "`")
        }.joined(separator: "\n")
    }

    /// `mathRevision` is `KaTeXRenderer.revision`: text built with a stand-in for an inline
    /// formula KaTeX hadn't drawn yet is built again when it changes; other text never is.
    static func segments(for markdown: String, options: Options = Options(), mathRevision: Int = 0) -> [MarkdownSegment] {
        segments(for: markdown, options: options, mathLayout: nil, mathRevision: mathRevision)
    }

    /// `mathLayout`: whether the document this one starts holds math, which lets every line in
    /// it grow; nil when it is the whole document.
    private static func segments(for markdown: String, options: Options, mathLayout: Bool?, mathRevision: Int) -> [MarkdownSegment] {
        let math = mathLayout.map { $0 ? "M" : "m" } ?? ""
        let key = "\(options.capitalizeFirstLetter ? 1 : 0)\(options.tightFirstHeading ? 1 : 0)\(options.reader ? 1 : 0)\(options.panel ? 1 : 0)\(options.listIndent)|\(options.turnTextSize ?? 0)\(math)|\(DSFont.textScale.factor)|\(markdown)" as NSString
        if let hit = cache.entries.object(forKey: key), hit.awaitsMathAt == nil || hit.awaitsMathAt == mathRevision { return hit.segments }
        let standInsBefore = MathRenderer.standInCount
        let result = splitBuild(markdown, options: options, mathLayout: mathLayout, mathRevision: mathRevision) ?? build(markdown, options: options, mathLayout: mathLayout)
        cache.entries.setObject(Box(result, awaitsMathAt: MathRenderer.standInCount != standInsBefore ? mathRevision : nil), forKey: key)
        return result
    }

    /// A streamed reply is parsed again on every update. Everything before its last finished
    /// table, code block or display math is parsed once and cached on its own, so those
    /// segments come back as the same objects and only the text after them is parsed again.
    private static func splitBuild(_ markdown: String, options: Options, mathLayout: Bool?, mathRevision: Int) -> [MarkdownSegment]? {
        guard !options.capitalizeFirstLetter, !markdown.contains("]:"),
              let split = stableSplit(markdown) else { return nil }
        let hasMath = mathLayout ?? !extractMath(markdown).1.isEmpty
        var head = segments(for: String(markdown[..<split]), options: options, mathLayout: hasMath, mathRevision: mathRevision)
        let gap: CGFloat
        switch head.last {
        case .table, .code: gap = 24
        case .math: gap = Typography(options).blockGap
        default: return nil
        }
        let tail = build(String(markdown[split...]), options: options, afterBlockGap: gap, mathLayout: hasMath)
        guard !tail.isEmpty, let last = head.last else { return nil }
        head[head.count - 1] = withBottomMargin(last, 0)
        return head + tail.map { $0.offsettingId(by: head.count) }
    }

    /// The start of the first line after the document's last top-level table, fenced code block
    /// or `$$` block that has a blank line before and after it, if any line follows. Cutting
    /// there leaves no block open across the cut: the parser closes the block at the blank line,
    /// and a block at the left margin can't be inside a list or a quote.
    static func stableSplit(_ markdown: String) -> String.Index? {
        var split: String.Index?
        var fence: Character?
        var fenceLength = 0
        var inMath = false
        var blockCounts = false
        var inTable = false
        var closed = false
        var blankSinceClose = false
        var blankBefore = true
        var lineStart = markdown.startIndex
        while lineStart < markdown.endIndex {
            let lineEnd = markdown[lineStart...].firstIndex(of: "\n") ?? markdown.endIndex
            let line = markdown[lineStart..<lineEnd]
            let thisLine = lineStart
            lineStart = lineEnd < markdown.endIndex ? markdown.index(after: lineEnd) : markdown.endIndex
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            let atMargin = line.first.map { !$0.isWhitespace && $0 != ">" } ?? false

            if let marker = fence {
                let run = trimmed.prefix { $0 == marker }
                if run.count >= fenceLength, trimmed.dropFirst(run.count).allSatisfy(\.isWhitespace) {
                    fence = nil
                    closed = blockCounts && atMargin
                    blankSinceClose = false
                }
                continue
            }
            if inMath {
                if trimmed == "$$" {
                    inMath = false
                    closed = blockCounts && atMargin
                    blankSinceClose = false
                }
                continue
            }
            if trimmed.isEmpty {
                if inTable {
                    inTable = false
                    closed = blockCounts
                }
                if closed { blankSinceClose = true }
                blankBefore = true
                continue
            }

            if closed, blankSinceClose { split = thisLine }
            closed = false
            blankSinceClose = false
            if let first = trimmed.first, first == "`" || first == "~", trimmed.hasPrefix(String(repeating: first, count: 3)) {
                fence = first
                fenceLength = trimmed.prefix { $0 == first }.count
                blockCounts = atMargin && blankBefore
            } else if trimmed == "$$" {
                inMath = true
                blockCounts = atMargin && blankBefore
            } else if trimmed.hasPrefix("|") {
                if !inTable {
                    inTable = true
                    blockCounts = atMargin && blankBefore
                }
            } else {
                inTable = false
            }
            blankBefore = false
        }
        return split
    }

    // MARK: - Math

    private static let mathOpen = "\u{E000}"
    private static let mathClose = "\u{E001}"
    private static let displayMathRegex = try! NSRegularExpression(pattern: "^\\$\\$[ \\t]*\\n([\\s\\S]+?)\\n\\$\\$[ \\t]*$", options: [.anchorsMatchLines])
    private static let inlineMathRegex = try! NSRegularExpression(pattern: "\\$\\$(.+?)\\$\\$", options: [])
    private static let tagDisplay = try! NSRegularExpression(pattern: "\\\\\\[([\\s\\S]+?)\\\\\\]", options: [])
    private static let tagInline = try! NSRegularExpression(pattern: "\\\\\\((.+?)\\\\\\)", options: [])
    private static let escapedCitation = /\d{1,3}/
    private static let codeSplit = try! NSRegularExpression(pattern: "(```[\\s\\S]*?(?:```|$)|`[^`\\n]*`)", options: [])

    /// `normalizeMathDelimiters` + math extraction: fenced `$$` is display math,
    /// `$$…$$` inline (single-dollar stays text — currency). Code stays untouched.
    private static func extractMath(_ source: String) -> (String, [String]) {
        guard source.contains("$$") || source.contains("\\[") || source.contains("\\(") else { return (source, []) }
        var maths: [String] = []
        let ns = source as NSString
        var result = ""
        var cursor = 0
        func transform(_ text: String) -> String {
            var t = text
            t = replacing(tagDisplay, in: t) { body in
                let expr = body.trimmingCharacters(in: .whitespacesAndNewlines)
                // A bare number is a citation marker with its brackets escaped (markdown for a
                // literal "[6]"), not a formula: it stays as written
                if expr.wholeMatch(of: escapedCitation) != nil { return "\\[\(body)\\]" }
                return "\n$$\n\(expr)\n$$\n"
            }
            t = replacing(tagInline, in: t) { "$$\($0.trimmingCharacters(in: .whitespacesAndNewlines))$$" }
            t = replacing(displayMathRegex, in: t) { body in
                maths.append(body)
                return "\n\n\(mathOpen)D\(maths.count - 1)\(mathClose)\n\n"
            }
            t = replacing(inlineMathRegex, in: t) { body in
                maths.append(body)
                return "\(mathOpen)I\(maths.count - 1)\(mathClose)"
            }
            return t
        }
        for match in codeSplit.matches(in: source, range: NSRange(location: 0, length: ns.length)) {
            result += transform(ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor)))
            result += ns.substring(with: match.range)
            cursor = match.range.location + match.range.length
        }
        result += transform(ns.substring(from: cursor))
        return (result, maths)
    }

    private static func replacing(_ regex: NSRegularExpression, in text: String, _ transform: (String) -> String) -> String {
        let ns = text as NSString
        var out = ""
        var cursor = 0
        for match in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            out += transform(ns.substring(with: match.range(at: 1)))
            cursor = match.range.location + match.range.length
        }
        return out + ns.substring(from: cursor)
    }

    // MARK: - List tightness

    /// Foundation's parser doesn't expose CommonMark's tight/loose distinction, so
    /// lists are scanned from the source in document order (the same pre-order the
    /// parser reports them in). A wrong guess only changes 16 vs 16.8pt text.
    static func listLooseness(in source: String) -> [Bool] {
        struct Open { var index: Int; var indent: Int; var contentOffset: Int; var marker: Character; var ordered: Bool }
        var results: [Bool] = []
        var stack: [Open] = []
        var blank = false
        var fence: String?
        let itemRegex = try! NSRegularExpression(pattern: "^( *)((?:[-*+])|(?:\\d{1,9}[.)]))( +|$)")

        for rawLine in source.components(separatedBy: "\n") {
            var line = rawLine
            while line.hasPrefix(">") || line.hasPrefix(" >") {
                line = String(line.drop { $0 == " " }.dropFirst())
                if line.hasPrefix(" ") { line.removeFirst() }
            }
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let openFence = fence {
                if trimmed.hasPrefix(openFence) { fence = nil }
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") { fence = String(trimmed.prefix(3)) }
            if trimmed.isEmpty {
                blank = true
                continue
            }
            let ns = line as NSString
            if let m = itemRegex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)), fence == nil {
                let indent = m.range(at: 1).length
                let markerText = ns.substring(with: m.range(at: 2))
                let ordered = markerText.first?.isNumber == true
                let marker = markerText.last ?? "-"
                let contentOffset = indent + m.range(at: 2).length + max(1, m.range(at: 3).length)
                while let top = stack.last, indent < top.indent, indent < top.contentOffset {
                    stack.removeLast()
                }
                if let top = stack.last, indent < top.contentOffset, top.ordered == ordered, top.marker == marker {
                    if blank { results[top.index] = true }
                    stack[stack.count - 1].contentOffset = contentOffset
                    stack[stack.count - 1].indent = indent
                } else {
                    if let top = stack.last, indent < top.contentOffset { stack.removeLast() }
                    results.append(false)
                    stack.append(Open(index: results.count - 1, indent: indent, contentOffset: contentOffset, marker: marker, ordered: ordered))
                }
                blank = false
            } else {
                let indent = line.prefix { $0 == " " }.count
                if blank {
                    while let top = stack.last, indent < top.contentOffset { stack.removeLast() }
                    if let top = stack.last { results[top.index] = true }
                }
                blank = false
            }
        }
        return results
    }

    // MARK: - Build

    private struct Leaf {
        enum Kind {
            case paragraph, header(Int), code(String?), rule, tableCell(row: Int, col: Int, tableId: Int, alignments: [MarkdownTable.Alignment]), html
        }
        var kind: Kind
        var id: Int
        var containers: [PresentationIntent.IntentType]
        var runs: AttributedString
    }

    /// `afterBlockGap`: the document continues one that ended with a block view, whose margin
    /// this one's first block collapses with. `mathLayout`: as in `segments(for:options:mathLayout:)`.
    static func build(_ raw: String, options: Options, afterBlockGap: CGFloat? = nil, mathLayout: Bool? = nil) -> [MarkdownSegment] {
        guard !raw.isEmpty else { return [] }
        let (mathless, maths) = extractMath(raw)
        let source = labellingImages(mathless)
        let linesGrow = mathLayout ?? !maths.isEmpty
        let parseOptions = AttributedString.MarkdownParsingOptions(
            allowsExtendedAttributes: true,
            interpretedSyntax: .full,
            failurePolicy: .returnPartiallyParsedIfPossible
        )
        let typography = Typography(options)
        guard let document = try? AttributedString(markdown: source, options: parseOptions) else {
            return [.text(id: 0, paragraphFallback(raw, typography), marginTop: afterBlockGap ?? 0, marginBottom: typography.trimsEdges ? 0 : typography.blockGap)]
        }

        let leaves = collectLeaves(document)
        let looseFlags = listLooseness(in: source)

        var segments: [MarkdownSegment] = []
        var nextId = 0
        var current: NSMutableAttributedString?
        /// Collapsed margin above `current`'s first block (TextKit ignores spacing before the
        /// first paragraph of a text view, so the segment carries it).
        var currentTopMargin: CGFloat = 0
        /// Bottom margin of the last emitted block, still uncollapsed.
        var pendingMargin: CGFloat = afterBlockGap ?? 0
        var lastWasText = false
        var listOrder: [Int: Int] = [:]
        var didCapitalize = false
        var seenFirstBlock = afterBlockGap != nil

        func flushText(marginBottom: CGFloat) {
            if let text = current {
                segments.append(.text(id: nextId, text, marginTop: currentTopMargin, marginBottom: marginBottom))
                nextId += 1
                current = nil
                currentTopMargin = 0
            }
        }

        /// The margin between text and a following block lives on the block, collapsed.
        func emit(block: () -> MarkdownSegment) {
            flushText(marginBottom: 0)
            segments.append(block())
            nextId += 1
            lastWasText = false
        }

        func looseness(of containers: [PresentationIntent.IntentType]) -> Bool {
            for intent in containers {
                switch intent.kind {
                case .orderedList, .unorderedList:
                    if listOrder[intent.identity] == nil { listOrder[intent.identity] = listOrder.count }
                default: break
                }
            }
            for intent in containers {
                switch intent.kind {
                case .orderedList, .unorderedList:
                    let idx = listOrder[intent.identity] ?? 0
                    return idx < looseFlags.count ? looseFlags[idx] : false
                default: continue
                }
            }
            return false
        }

        let explicitLeftColumns = MarkdownTable.explicitLeftColumns(in: source)
        var tableIndex = 0
        var i = 0
        while i < leaves.count {
            let leaf = leaves[i]
            let quoteDepth = leaf.containers.filter { if case .blockQuote = $0.kind { return true }; return false }.count
            let inList = leaf.containers.contains { if case .listItem = $0.kind { return true }; return false }
            let quoteMargin: CGFloat = quoteDepth > 0 && isFirstInQuote(leaves, i) ? typography.quoteMarginTop : 0
            let quoteBottom: CGFloat = quoteDepth > 0 && isLastInQuote(leaves, i) ? typography.quoteMarginBottom : 0

            switch leaf.kind {
            case .tableCell(_, _, let tableId, let alignments):
                var header: [Int: NSAttributedString] = [:]
                /// A stacked row labels its values with the header as written (the reading
                /// setting draws the header row itself in capitals).
                var headerText: [Int: String] = [:]
                var rows: [Int: [Int: NSAttributedString]] = [:]
                let explicitLeft = explicitLeftColumns.indices.contains(tableIndex) ? explicitLeftColumns[tableIndex] : []
                tableIndex += 1
                var bodyValues: [Int: [String]] = [:]
                var scan = i
                while scan < leaves.count, case .tableCell(let row, let col, let id, _) = leaves[scan].kind, id == tableId {
                    if row != 0 { bodyValues[col, default: []].append(String(leaves[scan].runs.characters)) }
                    scan += 1
                }
                let numericColumns = Set(bodyValues.compactMap { column, values in
                    (column >= alignments.count || alignments[column] == .left) && !explicitLeft.contains(column)
                        && MarkdownTable.isNumericColumn(values) ? column : nil
                })
                var j = i
                while j < leaves.count, case .tableCell(let row, let col, let id, _) = leaves[j].kind, id == tableId {
                    let style: InlineStyle = row == 0 ? .tableHeader : .tableCell
                    let cell = tableBlock(
                        inlineString(leaves[j].runs, style: style, maths: maths, typography: typography),
                        style: style,
                        typography: typography,
                        alignment: numericColumns.contains(col) ? .right : (col < alignments.count ? alignments[col] : .left),
                        fixedLineHeight: !linesGrow
                    )
                    if row == 0 {
                        header[col] = cell
                        headerText[col] = MarkdownUITextView.withoutLayoutCharacters(withMathSource(String(leaves[j].runs.characters), maths: maths))
                    } else {
                        rows[row, default: [:]][col] = cell
                    }
                    j += 1
                }
                i = j
                let columns = max(alignments.count, (header.keys.max() ?? -1) + 1)
                let blank = NSAttributedString()
                let table = MarkdownTable(
                    alignments: alignments,
                    header: (0..<columns).map { header[$0] ?? blank },
                    rows: rows.keys.sorted().map { key in (0..<columns).map { rows[key]?[$0] ?? blank } },
                    labels: (0..<columns).map { column in
                        let text = (headerText[column] ?? header[column]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        return tableBlock(
                            NSAttributedString(string: text, attributes: [.font: DSFont.ui(typography.reader ? 14 : 15.2, weight: 600), .foregroundColor: AppTheme.UI.textPrimary]),
                            style: .tableHeader,
                            typography: typography,
                            alignment: .left,
                            fixedLineHeight: true
                        )
                    },
                    ruled: typography.reader
                )
                let marginTop = typography.trimsEdges && !seenFirstBlock ? 0 : max(pendingMargin, quoteMargin)
                pendingMargin = 24
                seenFirstBlock = true
                emit { .table(id: nextId, table, marginTop: marginTop, marginBottom: 0) }
                continue
            case .code(let language):
                let code = String(leaf.runs.characters).replacingOccurrences(of: "\\n$", with: "", options: .regularExpression)
                let marginTop = typography.trimsEdges && !seenFirstBlock ? 0 : max(pendingMargin, quoteMargin)
                pendingMargin = 24
                seenFirstBlock = true
                emit { .code(id: nextId, language: language, code: code, marginTop: marginTop, marginBottom: 0) }
                i += 1
                continue
            default:
                break
            }

            // A paragraph holding only a fenced `$$` placeholder is its own view.
            let plain = String(leaf.runs.characters)
            if case .paragraph = leaf.kind {
                if plain.hasPrefix(mathOpen + "D"), plain.hasSuffix(mathClose),
                   let index = Int(plain.dropFirst(2).dropLast()), index < maths.count {
                    let marginTop = typography.trimsEdges && !seenFirstBlock ? 0 : max(pendingMargin, quoteMargin)
                    pendingMargin = typography.blockGap
                    seenFirstBlock = true
                    emit { .math(id: nextId, latex: maths[index], marginTop: marginTop, marginBottom: 0) }
                    i += 1
                    continue
                }
            }

            // Prose: merged into the current text run.
            let loose = inList && looseness(of: leaf.containers)
            let style: InlineStyle
            var marginTop: CGFloat = 0
            var marginBottom: CGFloat = 0
            switch leaf.kind {
            case .header(let level):
                style = .heading(level)
                if typography.reader {
                    marginTop = 36
                    marginBottom = 10
                } else if level <= 4 {
                    marginTop = 24
                    marginBottom = 12
                    if level == 1, options.tightFirstHeading { marginTop = 2 }
                }
            case .rule:
                style = .paragraph
            case .html:
                style = .paragraph
                marginBottom = typography.paragraphGap
            default:
                if inList && !loose {
                    style = .listItem
                } else {
                    style = .paragraph
                    marginBottom = typography.paragraphGap
                }
            }
            let isQuote = quoteDepth > 0
            let finalStyle: InlineStyle = isQuote ? style.quoted : style

            if inList {
                if isFirstLeafOfItem(leaves, i) { marginTop = max(marginTop, typography.listItemGap) }
                if isLastLeafOfItem(leaves, i) { marginBottom = max(marginBottom, typography.listItemGap) }
                if endsOutermostList(leaves, i) { marginBottom = max(marginBottom, typography.listGap) }
            }
            marginTop = max(marginTop, quoteMargin)
            marginBottom = max(marginBottom, quoteBottom)
            // A turn's first block: only a list item's own margin stays (it collapses through the list's).
            let collapsedTop = typography.trimsEdges && !seenFirstBlock
                ? (inList ? typography.listItemGap : 0)
                : max(pendingMargin, marginTop)

            var content = inlineString(leaf.runs, style: finalStyle, maths: maths, typography: typography)
            if options.capitalizeFirstLetter, !didCapitalize, case .paragraph = leaf.kind, content.length > 0 {
                didCapitalize = true
                let mutable = NSMutableAttributedString(attributedString: content)
                let first = (mutable.string as NSString).substring(to: 1)
                mutable.replaceCharacters(in: NSRange(location: 0, length: 1), with: first.uppercased())
                content = mutable
            }

            if case .rule = leaf.kind {
                // The rule's 2pt line holds the run whatever its font, and the font follows the
                // text size as the text's does: a run that keeps one size through every text size
                // is reported by Apple's audit as Dynamic Type only partly supported.
                content = NSAttributedString(string: "\u{200B}", attributes: [.font: UIFont.systemFont(ofSize: DSFont.scaledSize(1)), .mdRule: true])
            }

            let metrics = finalStyle.metrics(typography)
            let paragraph = NSMutableParagraphStyle()
            let quoteIndent = CGFloat(quoteDepth) * 16
            let listIndent = inList ? typography.listIndent * (typography.nestsListIndent ? CGFloat(listDepth(leaf.containers)) : 1) : 0
            paragraph.firstLineHeadIndent = hangingInset + quoteIndent + listIndent
            paragraph.headIndent = hangingInset + quoteIndent + listIndent
            paragraph.tailIndent = -hangingInset
            paragraph.lineBreakMode = .byWordWrapping
            if case .rule = leaf.kind {
                paragraph.minimumLineHeight = 2
                paragraph.maximumLineHeight = 2
            } else {
                paragraph.minimumLineHeight = metrics.lineHeight
                paragraph.maximumLineHeight = linesGrow ? 0 : metrics.lineHeight
            }

            let mutable = NSMutableAttributedString(attributedString: content)
            let full = NSRange(location: 0, length: mutable.length)
            mutable.addAttribute(.paragraphStyle, value: paragraph, range: full)
            if case .rule = leaf.kind {} else {
                mutable.addAttribute(.baselineOffset, value: metrics.baselineOffset, range: full)
                CitationChipBox.raiseChips(in: mutable, baselineOffset: metrics.baselineOffset)
            }
            if quoteDepth > 0 {
                mutable.addAttribute(.mdQuoteBars, value: quoteDepth, range: full)
            }
            if inList, isFirstLeafOfItem(leaves, i), mutable.length > 0 {
                mutable.addAttribute(.mdMarker, value: marker(for: leaf.containers, metrics: metrics, style: finalStyle, typography: typography), range: NSRange(location: 0, length: 1))
            }

            if current == nil {
                current = NSMutableAttributedString()
                if collapsedTop > 0, seenFirstBlock || marginTop > 0 || typography.trimsEdges {
                    currentTopMargin = collapsedTop
                }
            } else if let existing = current {
                // Spacing between blocks in one text view: the collapsed margin.
                let last = existing.length - 1
                if last >= 0, let style = existing.attribute(.paragraphStyle, at: last, effectiveRange: nil) as? NSParagraphStyle {
                    let updated = paragraphCopy(style)
                    updated.paragraphSpacing = collapsedTop
                    let range = (existing.string as NSString).paragraphRange(for: NSRange(location: last, length: 0))
                    existing.addAttribute(.paragraphStyle, value: updated, range: range)
                }
                // A marker stays on its item's first character: on the newline it would merge
                // with the next item's equal marker into one run, and only one would draw.
                var separator = existing.attributes(at: last, effectiveRange: nil)
                separator[.mdMarker] = nil
                existing.append(NSAttributedString(string: "\n", attributes: separator))
            }
            current?.append(mutable)
            pendingMargin = marginBottom
            lastWasText = true
            seenFirstBlock = true
            i += 1
        }
        // A turn's last block keeps only a list item's own margin (it collapses through the list's).
        let endMargin = typography.trimsEdges
            ? (leaves.last.map { leaf in leaf.containers.contains { if case .listItem = $0.kind { return true }; return false } } == true ? typography.listItemGap : 0)
            : pendingMargin
        flushText(marginBottom: endMargin)
        // A block view that ends the document keeps its own margin (web: margins stay
        // inside `.markdownBody`, a block formatting context).
        if !lastWasText, let last = segments.last {
            segments[segments.count - 1] = withBottomMargin(last, endMargin)
        }
        return segments
    }

    private static func withBottomMargin(_ segment: MarkdownSegment, _ margin: CGFloat) -> MarkdownSegment {
        switch segment {
        case .code(let id, let l, let c, let t, _): return .code(id: id, language: l, code: c, marginTop: t, marginBottom: margin)
        case .table(let id, let table, let t, _): return .table(id: id, table, marginTop: t, marginBottom: margin)
        case .math(let id, let l, let t, _): return .math(id: id, latex: l, marginTop: t, marginBottom: margin)
        case .text: return segment
        }
    }

    /// A cell's text as the single block of its own text view.
    private static func tableBlock(_ content: NSAttributedString, style: InlineStyle, typography: Typography, alignment: MarkdownTable.Alignment, fixedLineHeight: Bool) -> NSAttributedString {
        let metrics = style.metrics(typography)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byWordWrapping
        paragraph.minimumLineHeight = metrics.lineHeight
        paragraph.maximumLineHeight = fixedLineHeight ? metrics.lineHeight : 0
        switch alignment {
        case .left: paragraph.alignment = .left
        case .center: paragraph.alignment = .center
        case .right: paragraph.alignment = .right
        }
        let block = NSMutableAttributedString(attributedString: content)
        let full = NSRange(location: 0, length: block.length)
        block.addAttribute(.paragraphStyle, value: paragraph, range: full)
        block.addAttribute(.baselineOffset, value: metrics.baselineOffset, range: full)
        CitationChipBox.raiseChips(in: block, baselineOffset: metrics.baselineOffset)
        return block
    }

    private static func paragraphCopy(_ style: NSParagraphStyle) -> NSMutableParagraphStyle {
        (style.mutableCopy() as? NSMutableParagraphStyle) ?? NSMutableParagraphStyle()
    }

    private static func paragraphFallback(_ text: String, _ typography: Typography) -> NSAttributedString {
        NSAttributedString(string: text, attributes: [.font: DSFont.ui(typography.paragraphSize), .foregroundColor: AppTheme.UI.textPrimary])
    }

    private static func collectLeaves(_ document: AttributedString) -> [Leaf] {
        var leaves: [Leaf] = []
        var currentId: Int?
        for run in document.runs {
            let slice = AttributedString(document[run.range])
            guard let intent = run.presentationIntent else {
                // Raw HTML blocks: react-markdown (no rehype-raw) shows them as text.
                if run.inlinePresentationIntent?.contains(.blockHTML) == true {
                    let id = (leaves.last?.id ?? 0) - 1
                    leaves.append(Leaf(kind: .html, id: id, containers: [], runs: slice))
                    currentId = id
                }
                continue
            }
            let components = intent.components
            guard let first = components.first else { continue }
            if first.identity == currentId, !leaves.isEmpty {
                leaves[leaves.count - 1].runs.append(slice)
                continue
            }
            currentId = first.identity
            let containers = Array(components.dropFirst())
            switch first.kind {
            case .paragraph:
                leaves.append(Leaf(kind: .paragraph, id: first.identity, containers: containers, runs: slice))
            case .header(let level):
                leaves.append(Leaf(kind: .header(level), id: first.identity, containers: containers, runs: slice))
            case .codeBlock(let language):
                leaves.append(Leaf(kind: .code(language), id: first.identity, containers: containers, runs: slice))
            case .thematicBreak:
                leaves.append(Leaf(kind: .rule, id: first.identity, containers: containers, runs: slice))
            case .tableCell(let column):
                var row = 0
                var tableId = 0
                var alignments: [MarkdownTable.Alignment] = []
                for c in containers {
                    switch c.kind {
                    case .tableHeaderRow: row = 0
                    case .tableRow(let index): row = index
                    case .table(let columns):
                        tableId = c.identity
                        alignments = columns.map {
                            switch $0.alignment {
                            case .center: return .center
                            case .right: return .right
                            default: return .left
                            }
                        }
                    default: break
                    }
                }
                leaves.append(Leaf(kind: .tableCell(row: row, col: column, tableId: tableId, alignments: alignments), id: first.identity, containers: containers, runs: slice))
            default:
                leaves.append(Leaf(kind: .paragraph, id: first.identity, containers: containers, runs: slice))
            }
        }
        return leaves
    }

    private static func quoteIds(_ leaf: Leaf) -> Set<Int> {
        Set(leaf.containers.compactMap { if case .blockQuote = $0.kind { return $0.identity }; return nil })
    }

    private static func isFirstInQuote(_ leaves: [Leaf], _ index: Int) -> Bool {
        guard index > 0 else { return true }
        return quoteIds(leaves[index]).isDisjoint(with: quoteIds(leaves[index - 1]))
    }

    private static func isLastInQuote(_ leaves: [Leaf], _ index: Int) -> Bool {
        guard index + 1 < leaves.count else { return true }
        return quoteIds(leaves[index]).isDisjoint(with: quoteIds(leaves[index + 1]))
    }

    private static func itemId(_ leaf: Leaf) -> Int? {
        for c in leaf.containers { if case .listItem = c.kind { return c.identity } }
        return nil
    }

    private static func isFirstLeafOfItem(_ leaves: [Leaf], _ index: Int) -> Bool {
        guard let id = itemId(leaves[index]) else { return false }
        guard index > 0 else { return true }
        let previous = leaves[index - 1].containers.contains { $0.identity == id }
        return !previous
    }

    private static func isLastLeafOfItem(_ leaves: [Leaf], _ index: Int) -> Bool {
        guard let id = itemId(leaves[index]) else { return false }
        guard index + 1 < leaves.count else { return true }
        return !leaves[index + 1].containers.contains { $0.identity == id }
    }

    private static func isList(_ intent: PresentationIntent.IntentType) -> Bool {
        switch intent.kind {
        case .orderedList, .unorderedList: return true
        default: return false
        }
    }

    /// The last leaf of a list that isn't inside another one.
    private static func endsOutermostList(_ leaves: [Leaf], _ index: Int) -> Bool {
        guard let outermost = leaves[index].containers.last(where: isList) else { return false }
        guard index + 1 < leaves.count else { return true }
        return !leaves[index + 1].containers.contains { $0.identity == outermost.identity }
    }

    private static func listDepth(_ containers: [PresentationIntent.IntentType]) -> Int {
        containers.filter(isList).count
    }

    private static func marker(for containers: [PresentationIntent.IntentType], metrics: InlineStyle.Metrics, style: InlineStyle, typography: Typography) -> MarkdownMarker {
        var depth = 0
        var kind: MarkdownMarker.Kind?
        var ordinal = 1
        for c in containers {
            switch c.kind {
            case .listItem(let value):
                if kind == nil { ordinal = value }
            case .orderedList:
                if kind == nil { kind = .ordinal("\(ordinal).") } else { depth += 1 }
            case .unorderedList:
                if kind == nil { kind = .disc } else { depth += 1 }
            default: break
            }
        }
        var resolved = kind ?? .disc
        if case .disc = resolved {
            resolved = depth == 0 ? .disc : (depth == 1 ? .circle : .square)
        }
        // `::marker` takes the li's font (16px in a card) even when a loose item's <p> is 16.8.
        return MarkdownMarker(kind: resolved, font: DSFont.ui(typography.listItemSize), color: style.color, baselineFromTop: metrics.baselineFromTop)
    }

    // MARK: - Inline

    enum InlineStyle {
        case paragraph, listItem, heading(Int), tableHeader, tableCell
        indirect case quote(InlineStyle)

        struct Metrics {
            let font: UIFont
            let lineHeight: CGFloat
            let baselineOffset: CGFloat
            let baselineFromTop: CGFloat
        }

        var quoted: InlineStyle { .quote(self) }

        var isQuoted: Bool { if case .quote = self { return true }; return false }

        var base: InlineStyle { if case .quote(let inner) = self { return inner }; return self }

        /// The reading setting's h1–h3 sizes and line heights; h4–h6 are the text's own.
        private static let readerHeadings: [(size: CGFloat, lineHeight: CGFloat)] = [
            (24, 32), (21, 28), (19, 26)
        ]

        private static func readerHeading(_ level: Int, _ typography: Typography) -> (size: CGFloat, lineHeight: CGFloat) {
            guard level <= readerHeadings.count else {
                return (typography.paragraphSize, typography.paragraphSize * typography.lineHeight)
            }
            return readerHeadings[max(0, level - 1)]
        }

        func size(_ typography: Typography) -> CGFloat {
            switch base {
            case .paragraph: return typography.paragraphSize
            case .listItem: return typography.listItemSize
            case .heading(let level):
                if typography.reader { return Self.readerHeading(level, typography).size }
                return typography.headingBase * [2, 1.5, 1.17, 1, 0.83, 0.67][max(0, min(5, level - 1))]
            case .tableHeader: return typography.reader ? 12 : 15.2
            case .tableCell: return typography.reader ? 14 : 15.2
            case .quote: return typography.paragraphSize
            }
        }

        var weight: CGFloat {
            switch base {
            case .heading: return 700
            case .tableHeader: return 600
            default: return 400
            }
        }

        func weight(_ typography: Typography) -> CGFloat {
            guard typography.reader else { return weight }
            switch base {
            case .heading, .tableHeader: return 600
            case .tableCell: return 400
            default: return typography.bodyWeight
            }
        }

        /// The reading setting sets text and headings in the serif; tables stay in Roboto.
        func usesSerif(_ typography: Typography) -> Bool {
            guard typography.reader else { return false }
            switch base {
            case .paragraph, .listItem, .quote, .heading: return true
            default: return false
            }
        }

        func font(_ typography: Typography, weight: CGFloat? = nil, italic: Bool? = nil) -> UIFont {
            let size = size(typography)
            let resolvedWeight = weight ?? self.weight(typography)
            let resolvedItalic = italic ?? isQuoted
            return usesSerif(typography)
                ? DSFont.serif(size, weight: resolvedWeight, italic: resolvedItalic)
                : DSFont.ui(size, weight: resolvedWeight, italic: resolvedItalic)
        }

        var color: UIColor { isQuoted ? AppTheme.UI.textPrimary : AppTheme.UI.textPrimary }

        func color(_ typography: Typography) -> UIColor {
            if typography.reader, case .tableHeader = base { return AppTheme.UI.textMuted }
            return color
        }

        func metrics(_ typography: Typography) -> Metrics {
            let size = size(typography)
            let font = font(typography)
            var lineHeight = size * typography.lineHeight
            if typography.reader {
                switch base {
                case .heading(let level): lineHeight = Self.readerHeading(level, typography).lineHeight
                case .tableHeader: lineHeight = 16
                case .tableCell: lineHeight = 20
                default: break
                }
            }
            let box = WebLineBox(font: font, lineHeight: DSFont.scaledSize(lineHeight))
            // TextKit rests the descender on the bottom of a fixed line box.
            return Metrics(font: font, lineHeight: box.height, baselineOffset: box.height + font.descender - box.baseline, baselineFromTop: box.baseline)
        }
    }

    static func inlineString(_ runs: AttributedString, style: InlineStyle, maths: [String] = [], typography: Typography = .card) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let base = style
        let metrics = style.metrics(typography)
        for run in runs.runs {
            var text = String(runs[run.range].characters)
            let intent = run.inlinePresentationIntent ?? []
            if intent.contains(.lineBreak) { text = "\u{2028}" }
            if intent.contains(.softBreak) { text = " " }

            if text.contains(mathOpen) {
                appendMath(text, to: out, style: base, maths: maths, typography: typography)
                continue
            }

            if let link = run.link, let chip = CitationChipBox.chip(for: link, markers: text, baselineFromTop: metrics.baselineFromTop) {
                // The chip keeps its own gap from the word before it
                while out.string.last == " " {
                    out.deleteCharacters(in: NSRange(location: out.length - 1, length: 1))
                }
                out.append(chip)
                continue
            }

            var attributes: [NSAttributedString.Key: Any] = [:]
            let bold = intent.contains(.stronglyEmphasized)
            let italic = intent.contains(.emphasized) || base.isQuoted
            attributes[.foregroundColor] = base.color(typography)

            if intent.contains(.code) {
                let codeFont = DSFont.uiMono(typography.inlineCodeSize)
                attributes[.font] = codeFont
                attributes[.mdInlineCode] = InlineCodeBox(baselineFromTop: metrics.baselineFromTop, font: codeFont, parentLineHeight: metrics.lineHeight,
                                                          lineHeight: typography.lineHeight,
                                                          ownLineHeight: typography.inlineCodeLineHeight.map(DSFont.scaledSize))
                // The kern on a word joiner is padding that wraps onto the next line with the code.
                // A word joiner also forbids the break after a preceding space, except that a
                // zero-width space always gets its break.
                if let last = out.string.last, last.isWhitespace {
                    out.append(NSAttributedString(string: "\u{200B}", attributes: out.attributes(at: out.length - 1, effectiveRange: nil)))
                }
                let piece = NSMutableAttributedString(string: "\u{2060}" + text.webHyphenBreakable, attributes: attributes)
                piece.addAttribute(.kern, value: InlineCodeBox.paddingX, range: NSRange(location: 0, length: 1))
                piece.addAttribute(.kern, value: InlineCodeBox.paddingX, range: NSRange(location: piece.length - 1, length: 1))
                out.append(piece)
                continue
            }

            let weight = base.weight(typography)
            attributes[.font] = base.font(typography, weight: bold ? max(700, weight) : weight, italic: italic)
            if typography.reader, case .tableHeader = base.base {
                text = text.uppercased()
                attributes[.kern] = 0.06 * base.size(typography)
            }
            if intent.contains(.strikethrough) {
                attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                attributes[.strikethroughColor] = base.color
            }
            // An image in a reply is never loaded: fetching it would tell its host that the
            // reply was opened, and its address can carry what the model read. It's a link.
            if run.link == nil, let image = run.imageURL {
                if text.isEmpty { text = Self.imageLinkText(image) }
            }
            // Only a link that may leave the app is one; any other stays as its text.
            if let link = (run.link ?? run.imageURL).flatMap(ContentLinks.sanitized) {
                // The text view draws links with the string's own attributes (`linkTextAttributes`
                // is empty), so a citation chip can differ from a link.
                attributes[.link] = link
                attributes[.foregroundColor] = AppTheme.UI.textPrimary
                attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue
                attributes[.underlineColor] = AppTheme.UI.textPrimary
            }
            out.append(NSAttributedString(string: text.webHyphenBreakable, attributes: attributes))
        }
        return out
    }

    private static let mathPlaceholder = try! NSRegularExpression(pattern: "\(mathOpen)[DI](\\d+)\(mathClose)")

    /// Plain text with each formula as its LaTeX source, for a label that can't hold one.
    private static func withMathSource(_ text: String, maths: [String]) -> String {
        guard text.contains(mathOpen) else { return text }
        let ns = text as NSString
        var out = ""
        var cursor = 0
        for match in mathPlaceholder.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            if let index = Int(ns.substring(with: match.range(at: 1))), index < maths.count { out += maths[index] }
            cursor = match.range.location + match.range.length
        }
        return out + ns.substring(from: cursor)
    }

    private static func appendMath(_ text: String, to out: NSMutableAttributedString, style: InlineStyle, maths: [String], typography: Typography) {
        let ns = text as NSString
        let regex = mathPlaceholder
        var cursor = 0
        let attributes: [NSAttributedString.Key: Any] = [.font: style.font(typography), .foregroundColor: style.color(typography)]
        for match in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            out.append(NSAttributedString(string: ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor)), attributes: attributes))
            if let index = Int(ns.substring(with: match.range(at: 1))), index < maths.count {
                out.append(MathRenderer.inlineAttachment(latex: maths[index], fontSize: MathRenderer.inlineSize(textSize: style.size(typography), reader: typography.reader), color: style.color(typography)))
            }
            cursor = match.range.location + match.range.length
        }
        out.append(NSAttributedString(string: ns.substring(from: cursor), attributes: attributes))
    }
}

/// Attribute value carrying what the layout manager needs to draw an inline-code chip.
final class InlineCodeBox: NSObject {
    /// `padding: 0.2rem 0.4rem`.
    static let paddingX = LayoutUnit.truncating(6.4)
    static let paddingY = LayoutUnit.truncating(3.2)

    let baselineFromTop: CGFloat
    let font: UIFont
    let growsLineAbove: CGFloat
    let growsLineBelow: CGFloat

    /// - ownLineHeight: the code's line height as a length, when the block sets one (`line-height: 28px`
    ///   is inherited as 28); otherwise it scales with the font by `lineHeight`.
    init(baselineFromTop: CGFloat, font: UIFont, parentLineHeight: CGFloat, lineHeight: CGFloat = 1.7, ownLineHeight: CGFloat? = nil) {
        self.baselineFromTop = baselineFromTop
        self.font = font
        let own = WebLineBox(font: font, lineHeight: ownLineHeight ?? font.pointSize * lineHeight)
        growsLineAbove = max(0, own.baseline - baselineFromTop)
        growsLineBelow = max(0, (own.height - own.baseline) - (parentLineHeight - baselineFromTop))
    }
}
