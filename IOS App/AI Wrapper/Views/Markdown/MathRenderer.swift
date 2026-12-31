import SwiftUI
import UIKit
import SwiftMath

/// Renders LaTeX with KaTeX, as the web does (`KaTeXRenderer`). SwiftMath, which draws at once
/// but parses a subset of what KaTeX does, stands in while KaTeX is still drawing a formula.
enum MathRenderer {
    /// `.katex { font-size: 1.21em }`, KaTeX's own: a display formula in a card, on 16pt text.
    static let cardDisplaySize: CGFloat = 16 * 1.21
    /// The reading setting's `.katex-display > .katex { font-size: 1.15em }` on 17pt text.
    static let bandDisplaySize: CGFloat = 17 * 1.15

    /// `.katex`'s size on text of `textSize`: KaTeX's 1.21em, or the reading setting's 1.1em.
    static func inlineSize(textSize: CGFloat, reader: Bool) -> CGFloat {
        textSize * (reader ? 1.1 : 1.21)
    }

    private static let cache = NSCache<NSString, UIImage>()

    /// Counts inline formulas given a SwiftMath stand-in while KaTeX was still drawing them, so
    /// the parser knows which text to build again once KaTeX's revision changes.
    private(set) static var standInCount = 0

    static func clearCache() {
        cache.removeAllObjects()
        attachments.removeAllObjects()
        KaTeXRenderer.shared.clear()
    }

    /// SwiftMath's rendering, nil when it can't parse the LaTeX.
    static func image(latex: String, fontSize: CGFloat, display: Bool, color: UIColor) -> UIImage? {
        let key = "\(display ? "D" : "I")\(fontSize)\(color.hexKey)|\(latex)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        var math = MathImage(
            latex: latex,
            fontSize: fontSize,
            textColor: color,
            labelMode: display ? .display : .text,
            textAlignment: .left
        )
        let (error, parsed, _) = math.asImage()
        guard let image = error == nil ? parsed : stackedImage(latex: latex, fontSize: fontSize, display: display, color: color) else { return nil }
        cache.setObject(image, forKey: key)
        return image
    }

    /// LaTeX that only parses once `MathStacking` has rewritten it. MTMathUILabel is
    /// the one SwiftMath entry point that typesets a list built in code, so it lays
    /// the list out and this draws it the way `MathImage` does. When the labels sit
    /// on one side only, the image carries the formula row's baseline so inline math
    /// stays on the text's baseline instead of being centred with its labels.
    private static func stackedImage(latex: String, fontSize: CGFloat, display: Bool, color: UIColor) -> UIImage? {
        guard let prepared = MathStacking.prepare(latex) else { return nil }
        var error: NSError?
        guard let list = MTMathListBuilder.build(fromString: prepared, error: &error), error == nil else { return nil }
        let font = MathFont.latinModernFont.mtfont(size: fontSize)
        let ruler = MTMathUILabel()
        ruler.font = font
        let outcome = MathStacking.restructure(list, style: display ? .display : .text) { measured in
            ruler.mathList = measured
            return ruler.intrinsicContentSize.width
        }
        guard let outcome else { return nil }
        let label = MTMathUILabel()
        label.font = font
        label.labelMode = display ? .display : .text
        label.textAlignment = .left
        label.textColor = color
        label.mathList = list
        let fitted = label.intrinsicContentSize
        let size = CGSize(width: ceil(fitted.width), height: ceil(fitted.height))
        guard size.width > 0, size.height > 0 else { return nil }
        label.frame = CGRect(origin: .zero, size: size)
        label.layoutSubviews()
        guard let displayList = label.displayList else { return nil }
        let image = UIGraphicsImageRenderer(size: size).image { context in
            context.cgContext.concatenate(CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: 0, ty: size.height))
            displayList.draw(context.cgContext)
        }
        // The line's baseline sits where MTMathUILabel centres it; its one display is
        // the table, whose first or last row is the formula when labels are one-sided.
        let rows = (displayList.subDisplays.first as? MTMathListDisplay)?.subDisplays ?? []
        let lineBaseline = (size.height - max(displayList.ascent + displayList.descent, fontSize / 2)) / 2 + displayList.descent
        if outcome.rowsAbove == 0, outcome.rowsBelow > 0, let first = rows.first {
            return image.withBaselineOffset(fromBottom: lineBaseline + displayList.ascent - first.ascent)
        }
        if outcome.rowsBelow == 0, outcome.rowsAbove > 0, let last = rows.last {
            return image.withBaselineOffset(fromBottom: lineBaseline - displayList.descent + last.descent)
        }
        return image
    }

    /// One per formula, size and engine: an attachment only equals itself, and a streamed reply
    /// parsed again has to compare equal to what its text view already shows.
    private static let attachments = NSCache<NSString, NSTextAttachment>()

    /// Inline `$$x$$` at `fontSize`, `.katex`'s own size (`inlineSize`): the rendered formula as a
    /// text attachment sitting on the baseline, in the colour of the text around it, as `.katex`
    /// inherits `color`. The formula is a template image the text view tints with `color` when it
    /// draws, so a dynamic colour resolves for the view's own appearance, the app's theme
    /// included. While KaTeX is drawing it SwiftMath's rendering stands in; the LaTeX source in
    /// monospace is the last resort.
    static func inlineAttachment(latex: String, fontSize: CGFloat, color: UIColor = AppTheme.UI.textPrimary) -> NSAttributedString {
        let katex = KaTeXRenderer.shared.render(latex: latex, fontSize: fontSize, display: false)
        if case .pending = katex { standInCount += 1 }
        let engine: String
        let rendered: () -> UIImage?
        switch katex {
        case .image(let image):
            engine = "K"
            rendered = { image }
        case .pending, .failed:
            engine = "S"
            rendered = { image(latex: latex, fontSize: fontSize, display: false, color: .black) }
        }
        let key = "\(engine)\(fontSize)|\(latex)" as NSString
        let attachment: NSTextAttachment
        if let hit = attachments.object(forKey: key) {
            attachment = hit
        } else {
            guard let image = rendered() else {
                // A formula KaTeX hasn't drawn yet shows nothing rather than its source.
                if case .pending = katex { return NSAttributedString() }
                return NSAttributedString(string: latex, attributes: [.font: DSFont.uiMono(fontSize * 0.9), .foregroundColor: color])
            }
            let descent = image.baselineOffsetFromBottom ?? max(0, (image.size.height - fontSize) / 2)
            var template = image.withRenderingMode(.alwaysTemplate)
            if let baseline = image.baselineOffsetFromBottom { template = template.withBaselineOffset(fromBottom: baseline) }
            attachment = NSTextAttachment()
            attachment.image = template
            attachment.bounds = CGRect(x: 0, y: -descent, width: image.size.width, height: image.size.height)
            attachments.setObject(attachment, forKey: key)
        }
        let text = NSMutableAttributedString(attachment: attachment)
        text.addAttribute(.foregroundColor, value: color, range: NSRange(location: 0, length: text.length))
        return text
    }
}

private extension UIColor {
    var hexKey: String {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        getRed(&r, green: &g, blue: &b, alpha: &a)
        return "\(Int(r * 255))-\(Int(g * 255))-\(Int(b * 255))"
    }
}

/// Display math: `.katex-display` — scrolls in its own strip when wider than the
/// card, otherwise centered, with 0.25rem vertical padding.
struct MathBlockView: View {
    let latex: String
    /// The reading setting: the formula on its own band (`.katex-display`: the hover surface,
    /// 8pt corners, padded 18 by 16), at the text's 17pt × 1.15.
    var onBand = false
    @ObservedObject private var katex = KaTeXRenderer.shared
    /// `text-align: center` within the band, while a wider formula still scrolls.
    @State private var bandWidth: CGFloat = 0

    var body: some View {
        let size = onBand ? MathRenderer.bandDisplaySize : MathRenderer.cardDisplaySize
        switch katex.render(latex: latex, fontSize: size, display: true) {
        case .image(let image):
            formula(image)
        case .pending:
            if let image = MathRenderer.image(latex: latex, fontSize: size, display: true, color: .black) {
                formula(image)
            } else {
                formula(nil)
            }
        case .failed:
            if let image = MathRenderer.image(latex: latex, fontSize: size, display: true, color: .black) {
                formula(image)
            } else {
                Text(latex)
                    .webText(mono: 14.4, lineHeight: 24.48)
                    .foregroundStyle(AppTheme.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    /// A black-on-clear rendering tinted with the text colour; nil holds the formula's place
    /// while KaTeX draws one SwiftMath can't.
    private func formula(_ image: UIImage?) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Group {
                if let image {
                    // The formula is the image, so the image carries its source as its description.
                    Image(uiImage: image)
                        .renderingMode(.template)
                        .foregroundStyle(Color(uiColor: AppTheme.UI.textPrimary))
                        .accessibilityLabel(latex)
                } else {
                    Color.clear.frame(height: 24)
                }
            }
            .padding(.vertical, 4)
            .frame(minWidth: onBand ? bandWidth : 0)
        }
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { bandWidth = $0 }
        .padding(.vertical, onBand ? 14 : 0)
        .padding(.horizontal, onBand ? 16 : 0)
        .background(onBand ? AppTheme.overlayHover : Color.clear)
        .clipShape(RoundedRectangle(cornerRadius: onBand ? 8 : 0))
    }
}
