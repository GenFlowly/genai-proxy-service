import SwiftUI

/// A part placed in an instruction (the library's PartBox): the agent editor's instruction select
/// as its header (Part · name · owner), its Follow latest version / Pin to version radios and the
/// part's saved text, read-only in the reading face. The part's own page is where its text
/// changes; the name links there.
struct PartBoxView: View {
    /// A part not created yet: its name and text are fields.
    struct NewPart {
        var name: Binding<String>
        var text: Binding<String>
        /// Focus left the box's fields.
        var onLeave: () -> Void = {}
    }

    private enum Field { case name, text }

    let name: String
    /// "yours", "by maria · public", "by maria · not shared with you".
    let owner: String
    var unavailable = false
    /// The pinned version; nil follows the latest.
    var version: Int?
    var latestVersion: Int?
    var savedText = ""
    /// The reader may change the instruction around the box: the radios, Update to latest, Remove.
    var editable = false
    /// A record (a past version): only the name's link works.
    var readOnly = false
    var highlight = false
    /// "Pinned to v4 · Update to latest", for a Library part placed pinned.
    var pinnedNote = false
    /// A part just made from a selection: its name is a focused field.
    var naming: Binding<String>?
    var onNamingDone: () -> Void = {}
    var newPart: NewPart?
    var onModeChange: ((Int?) -> Void)?
    var onOpenPart: (() -> Void)?
    var onRemove: (() -> Void)?
    var onUpdateToLatest: (() -> Void)?
    let testId: String

    @FocusState private var focus: Field?

    private var canEdit: Bool { editable && !readOnly }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if pinnedNote, newPart == nil, let version { note(version) }
            if let newPart {
                newPartText(newPart)
            } else {
                SheetTextView(text: .constant(savedText), accessibilityLabel: L("instructionsPage.partBox.text"), style: .box, testId: "\(testId)-text")
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
                    .padding(.top, 12)
                    .padding(.bottom, 14)
                    .background(AppTheme.background)
            }
        }
        .background(AppTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: DSRadius.lg))
        .overlay(RoundedRectangle(cornerRadius: DSRadius.lg).strokeBorder(highlight || (newPart != nil && focus != nil) ? AppTheme.primary : AppTheme.border, lineWidth: highlight ? 2 : 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(testId)
        .onAppear {
            if naming != nil || (newPart != nil && highlight) {
                focus = newPart.map { $0.name.wrappedValue.isEmpty ? .name : .text } ?? .name
            }
        }
        .onChange(of: focus) { previous, now in
            if previous != nil, now == nil { newPart?.onLeave() }
        }
    }

    // MARK: Header

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                picker
                if !menuItems.isEmpty { menu }
            }
            if newPart == nil, onModeChange != nil || !editable {
                VersionModeRadios(
                    version: version,
                    latestVersion: latestVersion,
                    maxVersion: latestVersion,
                    disabled: !canEdit || unavailable || onModeChange == nil,
                    idPrefix: testId
                ) { onModeChange?($0) }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { Rectangle().fill(AppTheme.borderSubtle).frame(height: 1) }
    }

    /// The agent editor's stacked instruction select: "Part" in the label bar, then the name and
    /// its owner.
    private var picker: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                WebIcon(name: "link", size: 13, color: AppTheme.primary)
                Text(L("instructionsPage.partBox.part"))
                    .webText(12, 500)
                    .foregroundStyle(AppTheme.textPrimary)
                    .webLineLimit(1)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(AppTheme.surfaceInset)
            .overlay(alignment: .bottom) { Rectangle().fill(AppTheme.border).frame(height: 1) }
            .padding(.bottom, 1)
            nameRow
                .padding(.horizontal, 12)
                .frame(maxWidth: .infinity, minHeight: stackedFieldHeight, alignment: .leading)
        }
        .stackedFieldContainer(focused: focus == .name)
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private var nameRow: some View {
        if let naming {
            TextField(L("instructionsPage.partBox.namePlaceholder"), text: naming)
                .webText(16)
                .foregroundStyle(AppTheme.textPrimary)
                .focused($focus, equals: .name)
                .submitLabel(.done)
                .onSubmit(onNamingDone)
                .onChange(of: focus) { previous, now in if previous == .name, now != .name { onNamingDone() } }
                .accessibilityLabel(L("instructionsPage.partBox.name"))
                .accessibilityIdentifier("\(testId)-name-input")
        } else if let newPart {
            TextField(L("instructionsPage.partBox.namePlaceholder"), text: newPart.name)
                .webText(16)
                .foregroundStyle(AppTheme.textPrimary)
                .focused($focus, equals: .name)
                .submitLabel(.next)
                .onSubmit { focus = .text }
                .accessibilityLabel(L("instructionsPage.partBox.name"))
                .accessibilityIdentifier("\(testId)-name-input")
        } else {
            // The owner takes the next line when the name leaves no room, rather than being cut.
            FlowLayout(spacing: 6, lineSpacing: 2, fillWhenWider: true) {
                if let onOpenPart, !unavailable, !name.isEmpty {
                    Button(action: onOpenPart) {
                        Text(name).webText(16).foregroundStyle(AppTheme.primary).multilineTextAlignment(.leading)
                    }
                    .buttonStyle(WebPressStyle())
                    .accessibilityIdentifier("\(testId)-name")
                } else {
                    Text(name).webText(16)
                        .foregroundStyle(unavailable ? AppTheme.textMuted : AppTheme.textPrimary)
                        .accessibilityIdentifier("\(testId)-name")
                }
                if !owner.isEmpty {
                    Text("· " + owner).webText(13).foregroundStyle(AppTheme.textMuted).padding(.top, 2)
                        .accessibilityIdentifier("\(testId)-owner")
                }
            }
            .padding(.vertical, 8)
        }
    }

    // MARK: Menu

    private struct MenuItem: Identifiable {
        let id: String
        let label: String
        let icon: String
        var destructive = false
        let action: () -> Void
    }

    private var menuItems: [MenuItem] {
        guard !readOnly else { return [] }
        var items: [MenuItem] = []
        if canEdit, newPart == nil, !unavailable, version != nil, let onUpdateToLatest {
            items.append(MenuItem(id: "update", label: L("instructionsPage.partBox.updateToLatest"), icon: "refresh-icon", action: onUpdateToLatest))
        }
        if newPart == nil, !unavailable, let onOpenPart {
            items.append(MenuItem(id: "open", label: L("instructionsPage.partBox.openPart"), icon: "link", action: onOpenPart))
        }
        if canEdit, let onRemove {
            items.append(MenuItem(id: "remove", label: L("instructionsPage.partBox.removePart"), icon: "trash", destructive: true, action: onRemove))
        }
        return items
    }

    private var menu: some View {
        Menu {
            ForEach(menuItems) { item in
                Button(role: item.destructive ? .destructive : nil, action: item.action) {
                    Label { Text(item.label) } icon: { Image(item.icon).renderingMode(.template) }
                }
                .accessibilityIdentifier("\(testId)-\(item.id)")
            }
        } label: {
            WebIcon(name: "more-vertical", size: 20, color: AppTheme.textMuted)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(L("instructionsPage.partBox.actions"))
        .accessibilityIdentifier("\(testId)-menu")
    }

    // MARK: Note and new part

    private func note(_ version: Int) -> some View {
        HStack(spacing: 4) {
            Text(L("instructionsPage.partBox.pinnedTo", ["version": version])).webText(13).foregroundStyle(AppTheme.textMuted)
            if canEdit, !unavailable, let onUpdateToLatest {
                Text("·").webText(13).foregroundStyle(AppTheme.textMuted)
                Button(action: onUpdateToLatest) {
                    Text(L("instructionsPage.partBox.updateToLatest")).webText(13, 500).foregroundStyle(AppTheme.primary)
                        .frame(minHeight: 32)
                }
                .buttonStyle(WebPressStyle())
                .accessibilityIdentifier("\(testId)-pinned-note-update")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { Rectangle().fill(AppTheme.borderSubtle).frame(height: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("\(testId)-pinned-note")
    }

    private func newPartText(_ newPart: NewPart) -> some View {
        TextField(L("instructionsPage.partBox.textPlaceholder"), text: newPart.text, axis: .vertical)
            .lineLimit(3...)
            .focused($focus, equals: .text)
            .webText(serif: 16, lineHeight: 26.4)
            .foregroundStyle(AppTheme.textPrimary)
            .padding(.horizontal, 14)
            .padding(.top, 12)
            .padding(.bottom, 14)
            .frame(maxWidth: .infinity, minHeight: 96, alignment: .topLeading)
            .background(AppTheme.background)
            .accessibilityLabel(L("instructionsPage.partBox.text"))
            .accessibilityIdentifier("\(testId)-text-input")
    }
}
