import SwiftUI
import UIKit

/// The sheet's prose: the reading face at 17pt on a 1.7 line, heading lines bold
/// (`InstructionText.isHeadingLine`). Only the look changes; the text is kept as typed.
enum SheetTextStyle {
    static let size: CGFloat = 17
    static let lineHeight: CGFloat = 28.9

    static var regular: UIFont { DSFont.serif(size) }
    static var heading: UIFont { DSFont.serif(size, weight: 600) }

    static func attributes(heading: Bool) -> [NSAttributedString.Key: Any] {
        let font = heading ? self.heading : regular
        let box = WebLineBox(font: font, lineHeight: DSFont.scaledSize(lineHeight))
        let paragraph = NSMutableParagraphStyle()
        paragraph.minimumLineHeight = box.height
        paragraph.maximumLineHeight = box.height
        paragraph.lineBreakMode = .byWordWrapping
        return [
            .font: font,
            .foregroundColor: AppTheme.UI.textPrimary,
            .paragraphStyle: paragraph,
            .baselineOffset: box.height + font.descender - box.baseline,
        ]
    }

    /// Restyles every line of `storage` by the heading rule, keeping its characters.
    static func restyle(_ storage: NSTextStorage) {
        let text = NSString(string: storage.string)
        let all = NSRange(location: 0, length: text.length)
        storage.beginEditing()
        storage.setAttributes(attributes(heading: false), range: all)
        text.enumerateSubstrings(in: all, options: .byLines) { line, _, enclosing, _ in
            if let line, InstructionText.isHeadingLine(line) { storage.setAttributes(attributes(heading: true), range: enclosing) }
        }
        storage.endEditing()
    }
}

/// One text block of the sheet, as a text view that sizes itself to its text.
struct SheetTextView: UIViewRepresentable {
    @Binding var text: String
    var editable = false
    var placeholder: String?
    var accessibilityLabel: String = ""
    let testId: String

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> SheetUITextView {
        let view = SheetUITextView()
        view.delegate = context.coordinator
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.adjustsFontForContentSizeCategory = false
        view.autocorrectionType = .default
        view.typingAttributes = SheetTextStyle.attributes(heading: false)
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.accessibilityIdentifier = testId
        apply(text, to: view)
        return view
    }

    func updateUIView(_ view: SheetUITextView, context: Context) {
        context.coordinator.parent = self
        view.isEditable = editable
        view.isSelectable = true
        view.placeholder = placeholder
        view.accessibilityLabel = accessibilityLabel
        if view.text != text { apply(text, to: view) }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: SheetUITextView, context: Context) -> CGSize? {
        let width = proposal.width ?? uiView.bounds.width
        guard width > 0, width.isFinite else { return nil }
        let fitted = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: width, height: max(ceil(fitted.height), DSFont.scaledSize(SheetTextStyle.lineHeight)))
    }

    private func apply(_ text: String, to view: SheetUITextView) {
        let selected = view.selectedRange
        view.textStorage.setAttributedString(NSAttributedString(string: text))
        SheetTextStyle.restyle(view.textStorage)
        let length = (text as NSString).length
        view.selectedRange = NSRange(location: min(selected.location, length), length: 0)
        view.refreshPlaceholder()
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: SheetTextView

        init(_ parent: SheetTextView) { self.parent = parent }

        func textViewDidChange(_ textView: UITextView) {
            SheetTextStyle.restyle(textView.textStorage)
            textView.typingAttributes = SheetTextStyle.attributes(heading: false)
            (textView as? SheetUITextView)?.refreshPlaceholder()
            if parent.text != textView.text { parent.text = textView.text }
        }
    }
}

/// The text view, with a placeholder line while it is empty.
final class SheetUITextView: UITextView {
    var placeholder: String? {
        didSet {
            placeholderLabel.attributedText = placeholder.map { text in
                var attributes = SheetTextStyle.attributes(heading: false)
                attributes[.foregroundColor] = AppTheme.UI.textMuted
                return NSAttributedString(string: text, attributes: attributes)
            }
            refreshPlaceholder()
        }
    }

    private let placeholderLabel: UILabel = {
        let label = UILabel()
        label.numberOfLines = 0
        label.isAccessibilityElement = false
        return label
    }()

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        addSubview(placeholderLabel)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func layoutSubviews() {
        super.layoutSubviews()
        placeholderLabel.frame = CGRect(x: 0, y: 0, width: bounds.width, height: placeholderLabel.sizeThatFits(CGSize(width: bounds.width, height: .greatestFiniteMagnitude)).height)
    }

    override func sizeThatFits(_ size: CGSize) -> CGSize {
        let fitted = super.sizeThatFits(size)
        guard text.isEmpty, placeholder != nil else { return fitted }
        let label = placeholderLabel.sizeThatFits(CGSize(width: size.width, height: .greatestFiniteMagnitude))
        return CGSize(width: fitted.width, height: max(fitted.height, label.height))
    }

    func refreshPlaceholder() {
        placeholderLabel.isHidden = !text.isEmpty || placeholder == nil
        setNeedsLayout()
    }
}
