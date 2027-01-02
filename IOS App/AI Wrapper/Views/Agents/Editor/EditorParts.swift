import SwiftUI

// Small pieces the agent editor's steps share: labels with an info tip, variable tags, name
// and number fields, inline selects and links.

/// A field's label (13/600 muted), with the tip the web shows on its ⓘ.
struct EditorLabel: View {
    let text: String
    var info: String?

    init(_ text: String, info: String? = nil) {
        self.text = text
        self.info = info
    }

    var body: some View {
        HStack(spacing: 5) {
            Text(text).webText(13, 600).foregroundStyle(AppTheme.textMuted)
            if let info { InfoDot(text: info) }
        }
    }
}

/// The web's InfoTip: an ⓘ that shows its text when tapped.
struct InfoDot: View {
    let text: String

    var body: some View {
        WebIcon(name: "info", size: 13, color: AppTheme.textMuted)
            .webTooltip(text)
            .accessibilityLabel(text)
    }
}

/// A line of muted help under a field.
struct EditorHint: View {
    let text: String
    var color: Color = AppTheme.textMuted

    var body: some View {
        Text(text).webText(12.5, lineHeight: 17.5).foregroundStyle(color)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// A text action: "+ Add a field", "See what's sent".
struct EditorLink: View {
    let text: String
    var muted = false
    var disabled = false
    var id: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(text).webText(13, 500)
                .foregroundStyle(disabled ? AppTheme.textMuted : muted ? AppTheme.textMuted : AppTheme.primary)
                .frame(minHeight: 32)
                .contentShape(Rectangle())
        }
        .buttonStyle(WebPressStyle())
        .disabled(disabled)
        .accessibilityIdentifier(id ?? "")
    }
}

/// A value as a tag: the writing step's color and a plain name.
struct VariableTagView: View {
    let label: String
    let color: Color
    var error = false
    var disabled = false

    var body: some View {
        Text(label)
            .webText(12.5, 600)
            .foregroundStyle(AppTheme.tagText(error ? AppTheme.danger : color))
            .lineLimit(1)
            .webTextAccessibilityFrame()
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background((error ? AppTheme.danger : color).opacity(0.12), in: RoundedRectangle(cornerRadius: 5))
            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder((error ? AppTheme.danger : color).opacity(0.35), lineWidth: 1))
            .opacity(disabled ? 0.45 : 1)
    }
}

/// Text whose `{key}` placeholders read as their values' names, in their writers' colors.
struct TaggedText: View {
    let text: String
    let tag: (String) -> (label: String, color: Color)
    var size: CGFloat = 13
    var color: Color = AppTheme.textMuted

    var body: some View {
        Text(attributed).webText(size, lineHeight: size * 1.4).foregroundStyle(color)
    }

    private var attributed: AttributedString {
        var out = AttributedString()
        for part in StepVariables.parseTemplate(text) {
            switch part {
            case .text(let text):
                out += AttributedString(text)
            case .variable(let key):
                let (label, tint) = tag(key)
                var piece = AttributedString("\u{2009}\(label)\u{2009}")
                piece.foregroundColor = AppTheme.tagText(tint)
                piece.backgroundColor = tint.opacity(0.13)
                piece.font = .system(size: size, weight: .semibold)
                out += piece
            }
        }
        return out
    }
}

/// A value's name, renamed in place: Return or leaving the field keeps it; a blank name puts
/// the old one back (NameInput.tsx).
struct NameField: View {
    let value: String
    var color: Color = AppTheme.primary
    var maxLength: Int?
    var accessibility: String
    var id: String?
    let onRename: (String) -> Void

    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        TextField("", text: $text)
            .webText(13, 600)
            .foregroundStyle(AppTheme.tagText(color))
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.done)
            .focused($focused)
            .fixedSize()
            .frame(minWidth: 60, alignment: .leading)
            .padding(.horizontal, 7)
            .frame(minHeight: 28)
            .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(focused ? color : color.opacity(0.35), lineWidth: 1))
            .accessibilityLabel(accessibility)
            .accessibilityIdentifier(id ?? "")
            .onAppear { text = value }
            .onChange(of: value) { _, new in if !focused { text = new } }
            .onChange(of: text) { _, new in
                if let maxLength, new.count > maxLength { text = String(new.prefix(maxLength)) }
            }
            .onChange(of: focused) { _, isFocused in if !isFocused { commit() } }
            .onSubmit { focused = false }
    }

    private func commit() {
        let name = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty {
            text = value
        } else if name != value {
            onRename(name)
        }
    }
}

/// A number setting held to its range (NumberInput.tsx): it keeps the text as typed while it
/// has focus and saves each number that fits; one out of range is brought into it (rounded
/// for whole-number keys) when the field is left, and clearing the field removes the setting.
/// A stored value that isn't edited is never rewritten.
struct EditorNumberField: View {
    let value: Double?
    var placeholder = ""
    var min: Double = -.infinity
    var max: Double = .infinity
    var integer = false
    var width: CGFloat?
    var disabled = false
    var id: String?
    var accessibility = ""
    let onChange: (Double?) -> Void

    @State private var text = ""
    @State private var typed = false
    @FocusState private var focused: Bool

    var body: some View {
        TextField(placeholder, text: $text)
            .keyboardType(integer ? .numberPad : .decimalPad)
            .focused($focused)
            .disabled(disabled)
            .modifier(WebFontModifier(uiFont: DSFont.uiArial(15)))
            .foregroundStyle(disabled ? AppTheme.textMuted : AppTheme.textPrimary)
            .padding(.horizontal, 12)
            .frame(width: width, height: 40)
            .frame(maxWidth: width == nil ? .infinity : nil)
            .background(disabled ? AppTheme.surfaceInset : AppTheme.surface)
            .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(focused ? AppTheme.primary : AppTheme.border, lineWidth: 1))
            .accessibilityLabel(accessibility)
            .accessibilityIdentifier(id ?? "")
            .onAppear { text = Self.format(value) }
            .onChange(of: value) { _, new in if !focused { text = Self.format(new) } }
            .onChange(of: focused) { _, isFocused in
                if isFocused { typed = false } else { leave() }
            }
            .onChange(of: text) { old, new in
                guard focused, old != new else { return }
                typed = true
                let trimmed = new.trimmingCharacters(in: .whitespaces)
                if trimmed.isEmpty {
                    if value != nil { onChange(nil) }
                    return
                }
                if let number = Self.number(trimmed), fits(number), number != value { onChange(number) }
            }
    }

    private func fits(_ number: Double) -> Bool { Self.fits(number, min: min, max: max, integer: integer) }

    /// Whether a typed number is saved as it's typed: in range, and whole when it must be.
    static func fits(_ number: Double, min: Double, max: Double, integer: Bool) -> Bool {
        number.isFinite && number >= min && number <= max && (!integer || number == number.rounded())
    }

    /// The number a typed one becomes when the field is left: in range, rounded when whole.
    static func kept(_ number: Double, min: Double, max: Double, integer: Bool) -> Double {
        Swift.min(max, Swift.max(min, integer ? GraphCanonical.jsRound(number) : number))
    }

    private func leave() {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        if typed, !trimmed.isEmpty, let number = Self.number(trimmed), number.isFinite {
            let kept = Self.kept(number, min: min, max: max, integer: integer)
            if kept != value { onChange(kept) }
            text = Self.format(kept)
        } else {
            text = Self.format(value)
        }
        typed = false
    }

    static func number(_ text: String) -> Double? {
        Double(text.replacingOccurrences(of: ",", with: "."))
    }

    static func format(_ value: Double?) -> String {
        guard let value else { return "" }
        return JSONValue.jsNumber(value)
    }
}

/// A compact `<select>` for a flow step's line: the picked option's label with a chevron.
struct InlineSelect: View {
    let value: String
    var placeholder = ""
    let options: [InputSelectWithHint.Option]
    var disabled = false
    var id: String?
    let onChange: (String) -> Void

    var body: some View {
        Menu {
            ForEach(options) { option in
                Button {
                    onChange(option.value)
                } label: {
                    if option.value == value { Label(option.label, systemImage: "checkmark") } else { Text(option.label) }
                }
            }
        } label: {
            HStack(spacing: 6) {
                Text(options.first { $0.value == value }?.label ?? placeholder)
                    .webText(13.5, 500)
                    .foregroundStyle(value.isEmpty ? AppTheme.textMuted : AppTheme.textPrimary)
                    .lineLimit(1)
                SelectChevron().scaleEffect(0.8)
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 32)
            .background(AppTheme.surface)
            .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
        }
        .disabled(disabled)
        .opacity(disabled ? 0.6 : 1)
        .accessibilityIdentifier(id ?? "")
    }
}

/// A field with its label above it, the way the step settings stack them.
struct EditorField<Content: View>: View {
    let label: String
    var info: String?
    var hint: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            EditorLabel(label, info: info)
            content
            if let hint { EditorHint(text: hint) }
        }
    }
}

/// A switch with its label beside it.
struct EditorSwitchRow: View {
    let label: String
    var info: String?
    let isOn: Bool
    var disabled = false
    var id: String?
    let onChange: (Bool) -> Void

    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: 5) {
                Text(label).webText(14, 500).foregroundStyle(disabled ? AppTheme.textMuted : AppTheme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                if let info { InfoDot(text: info) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            SettingsSwitch(isOn: isOn, disabled: disabled, label: label, onChange: onChange)
                .accessibilityIdentifier(id ?? "")
        }
        .frame(minHeight: 36)
    }
}

/// `{key}` text in the agent editor's placeholders.
nonisolated func fill(_ template: String, _ values: [String: CustomStringConvertible]) -> String {
    values.reduce(template) { out, pair in out.replacingOccurrences(of: "{\(pair.key)}", with: String(describing: pair.value)) }
}
