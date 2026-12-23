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

/// One text block of the sheet, as a text view that sizes itself to its text. Editable, it
/// reports its caret, a `/` typed at the start of a word, and Make this a part from the
/// selection's menu.
struct SheetTextView: UIViewRepresentable {
    @Binding var text: String
    var editable = false
    var placeholder: String?
    var accessibilityLabel: String = ""
    /// Make this a part in the text selection menu, with the selection's range and text.
    var onMakePart: ((NSRange, String) -> Void)?
    /// A `/` was typed at the start of a word, at this offset (UTF-16).
    var onSlash: ((Int) -> Void)?
    var onCaret: ((Int) -> Void)?
    var onFocus: ((Bool) -> Void)?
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
        view.tintColor = AppTheme.UI.primary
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
        view.invalidateIntrinsicContentSize()
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: SheetTextView
        /// Where a `/` that opens the picker went in, until the change lands.
        private var slashAt: Int?

        init(_ parent: SheetTextView) { self.parent = parent }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            slashAt = nil
            guard text == "/", range.length == 0, parent.onSlash != nil else { return true }
            let content = textView.text as NSString
            let before = range.location == 0 ? nil : content.substring(with: NSRange(location: range.location - 1, length: 1))
            if before == nil || before!.rangeOfCharacter(from: .whitespacesAndNewlines) != nil { slashAt = range.location }
            return true
        }

        func textViewDidChange(_ textView: UITextView) {
            let selected = textView.selectedRange
            SheetTextStyle.restyle(textView.textStorage)
            textView.selectedRange = selected
            textView.typingAttributes = SheetTextStyle.attributes(heading: false)
            (textView as? SheetUITextView)?.refreshPlaceholder()
            textView.invalidateIntrinsicContentSize()
            if parent.text != textView.text { parent.text = textView.text }
            if let slashAt {
                self.slashAt = nil
                parent.onSlash?(slashAt)
            }
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            parent.onCaret?(textView.selectedRange.location)
        }

        func textViewDidBeginEditing(_ textView: UITextView) { parent.onFocus?(true) }
        func textViewDidEndEditing(_ textView: UITextView) { parent.onFocus?(false) }

        func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
            guard let onMakePart = parent.onMakePart, range.length > 0,
                  !(textView.text as NSString).substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            let selected = (textView.text as NSString).substring(with: range)
            let make = UIAction(title: L("instructionsPage.sheet.makePart"), image: UIImage(named: "link")?.withRenderingMode(.alwaysTemplate)) { _ in
                onMakePart(range, selected)
            }
            make.accessibilityIdentifier = "make-part"
            return UIMenu(children: [make] + suggestedActions)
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
