import SwiftUI

/// `/instructions` (InstructionsPage.tsx's root view): opens the instruction opened here last,
/// else the first in the menu's order, else a new one. Its L2 Menu holds the list.
struct InstructionsPageView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter

    var body: some View {
        DetailScaffold(title: L("instructionsPage.title"), onLeading: router.openPageMenu) {
            ProgressView().frame(maxWidth: .infinity).padding(.top, 64)
        }
        // Onboard also writes the list, in its own order; the refresh has to land after it.
        .task(id: auth.isOnboarding) {
            guard !auth.isOnboarding else { return }
            await auth.refreshInstructions()
            guard router.route == .instructions else { return }
            router.replace(Self.target(auth.customerInstructions, remembered: Self.remembered(customerId: auth.customerId)))
        }
    }

    /// Where `/instructions` lands.
    static func target(_ instructions: [InstructionResponse], remembered: String?) -> AppRouter.Route {
        if let remembered, instructions.contains(where: { $0.id == remembered }) { return .instructionDetail(remembered) }
        if let first = InstructionLabels.sortedForMenu(instructions).first { return .instructionDetail(first.id) }
        return .instructionEdit(nil)
    }

    static func remember(_ instructionId: String, customerId: String?) {
        guard let customerId else { return }
        CacheStore.shared.writeString(instructionId, key: StorageSuffix.customerKey(customerId, StorageSuffix.lastInstruction))
    }

    static func remembered(customerId: String?) -> String? {
        customerId.flatMap { CacheStore.shared.readString(StorageSuffix.customerKey($0, StorageSuffix.lastInstruction)) }
    }
}

/// InstructionTile (component library): color accent, icon + title, 140-character preview,
/// tag chips, and a footer with the owner's avatar and version badge.
struct InstructionTileView: View {
    let instruction: InstructionResponse
    /// The creator's avatar URL ("" = fallback icon); nil omits the avatar.
    var owner: String?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private static let previewLength = 140

    /// Cut first, then collapse: HTML renders the raw text's newlines as single spaces.
    private var preview: String {
        let text = instruction.instruction
        let cut = text.count > Self.previewLength ? String(text.prefix(Self.previewLength)) + "…" : text
        return cut.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    var body: some View {
        // At the accessibility sizes the icon goes above the name: beside it, it leaves the name a
        // column too narrow for its words.
        let heading = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 9.6))
            : AnyLayout(HStackLayout(spacing: 9.6))
        VStack(alignment: .leading, spacing: 12) {
            heading {
                if let icon = instruction.icon, !icon.isEmpty {
                    EmojiIcon(text: icon)
                }
                WebTruncatedLine(instruction.name.isEmpty ? L("common.instructionTile.untitledInstruction") : instruction.name)
                    .webText(17.6, 600)
                    .foregroundStyle(AppTheme.textPrimary)
            }

            Text(preview)
                .webText(14.4, lineHeight: 21.6)
                .foregroundStyle(AppTheme.textMuted)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)

            if let tags = instruction.tags, !tags.isEmpty {
                FlowLayout(spacing: 4.8) {
                    ForEach(tags, id: \.self) { tag in
                        WebTruncatedLine("#\(tag)")
                            .webText(12, 500)
                            .foregroundStyle(AppTheme.textMuted)
                            .padding(.horizontal, 9.6)
                            .padding(.vertical, 2.4)
                            .background(AppTheme.surfaceInset)
                            .clipShape(Capsule())
                    }
                }
            }

            // `margin-top: auto`: pinned to the bottom of a tile taller than its content.
            HStack {
                if let owner {
                    AvatarImage(picture: owner.isEmpty ? nil : owner, size: 24, placeholderColor: AppTheme.textMuted)
                }
                Spacer(minLength: 0)
                Text("v\(instruction.version)")
                    .webText(12, 500)
                    .foregroundStyle(AppTheme.textMuted)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(AppTheme.surfaceInset)
                    .clipShape(RoundedRectangle(cornerRadius: DSRadius.sm))
            }
            .frame(maxHeight: .infinity, alignment: .bottom)
        }
        .padding(25)
        .frame(maxWidth: .infinity, minHeight: 180, alignment: .leading)
        .background(AppTheme.surface)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(instruction.color.flatMap { $0.isEmpty ? nil : Color(hex: $0) } ?? AppTheme.primary)
                .frame(height: 4)
        }
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(AppTheme.border, lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: 12))
    }
}

/// An instruction's emoji run. Chrome's advance for the color emoji font isn't proportional to
/// the size (22pt at 20, 15pt at 12) and differs from CoreText's, so each glyph gets its own cell.
/// The glyph and its cell grow with the text size, as the name beside them does.
struct EmojiIcon: View {
    let text: String
    var size: CGFloat = 20
    var advance: CGFloat = 22
    var lineHeight: CGFloat = 20

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(text.enumerated()), id: \.offset) { _, glyph in
                Text(String(glyph))
                    .font(DSFont.emoji(size))
                    .lineHeight(nil)
                    .textRenderer(PlainTextRenderer())
                    .fixedSize()
                    .frame(width: DSFont.scaledSize(advance), height: DSFont.scaledSize(lineHeight), alignment: .leading)
            }
        }
        // Decoration beside the name it illustrates; VoiceOver reads the name.
        .accessibilityDecoration()
    }
}

/// InstructionPickerModal.tsx: debounced server-side search + recently used tiles.
struct InstructionPickerModal: View {
    @Environment(\.windowHeight) private var windowHeight
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    var onClose: () -> Void = {}
    let onSelect: (InstructionResponse) -> Void

    @State private var query = ""
    @State private var recent: [InstructionResponse] = []
    @State private var results: [InstructionResponse] = []
    @State private var isLoading = false
    @State private var hasError = false
    @State private var setupError: SearchSetupReason?
    @State private var notice: String?
    @State private var searchTask: Task<Void, Never>?
    @State private var tilesHeight: CGFloat = 0

    /// `max-height: 55vh`.
    private static let tilesMaxHeightFraction: CGFloat = 0.55

    private var isSearching: Bool { !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var shown: [InstructionResponse] { isSearching ? results : recent }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            InputTextWithHint(placeholder: L("conversation.instructionPicker.searchPlaceholder"), text: $query, autofocus: true)
                .onChange(of: query) { _, value in scheduleSearch(value) }

            Text((isSearching ? L("conversation.instructionPicker.searchResults") : L("conversation.instructionPicker.recentlyUsed")).uppercased())
                .webText(13.6, 600)
                .kerning(0.544)
                .foregroundStyle(AppTheme.textMuted)

            if isSearching { SearchNotice(code: notice, onLeave: onClose) }

            if isSearching && !auth.isAuthenticated {
                stateText(L("conversation.instructionPicker.signInToSearch"))
                    .accessibilityIdentifier("instruction-picker-sign-in")
            } else if isSearching, let setupError {
                notSetUp(setupError)
            } else if hasError {
                stateText(L("conversation.instructionPicker.error"))
            } else if isLoading && shown.isEmpty {
                stateText(L("conversation.instructionPicker.loading"))
            } else if shown.isEmpty {
                stateText(isSearching ? L("conversation.instructionPicker.noResults") : L("conversation.instructionPicker.noRecent"))
            } else {
                ScrollView {
                    VStack(spacing: 12) {
                        ForEach(shown) { instruction in
                            Button { onSelect(instruction) } label: {
                                InstructionTileView(instruction: instruction)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { tilesHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: min(tilesHeight, windowHeight * Self.tilesMaxHeightFraction))
            }
        }
        .task { await loadRecent() }
    }

    private func stateText(_ text: String) -> some View {
        Text(text).webText(14.4).foregroundStyle(AppTheme.textMuted)
    }

    private func notSetUp(_ reason: SearchSetupReason) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            stateText(reason.message)
            Button {
                onClose()
                router.navigate(.settings(reason.settingsSection))
            } label: {
                Text(L("common.search.openSettings")).webText(14.4).foregroundStyle(AppTheme.primary)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("instruction-picker-open-settings")
        }
        .accessibilityIdentifier("instruction-picker-not-set-up")
    }

    /// Stale-while-revalidate: the last known list paints first, then refreshes.
    private func loadRecent() async {
        let key = auth.customerId.map { StorageSuffix.customerKey($0, StorageSuffix.recentInstructions) }
        let cached = key.flatMap { CacheStore.shared.read([InstructionResponse].self, key: $0) }
        if let cached { recent = cached }
        isLoading = true
        defer { isLoading = false }
        guard let answer = await auth.ask({ try await InstructionService.recentInstructions(token: $0, limit: 3) }) else { return }
        do {
            let response = try answer.get()
            recent = response
            if let key { CacheStore.shared.write(response, key: key) }
        } catch {
            if cached == nil { hasError = true }
        }
    }

    private func scheduleSearch(_ value: String) {
        searchTask?.cancel()
        notice = nil
        let term = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else {
            hasError = false
            setupError = nil
            return
        }
        guard auth.isAuthenticated else { return }
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard !Task.isCancelled, let token = try? await auth.getAccessTokenSilently() else { return }
            isLoading = true
            hasError = false
            setupError = nil
            defer { isLoading = false }
            do {
                let found = try await InstructionService.searchInstructions(token: token, query: term)
                guard !Task.isCancelled else { return }
                results = found.instructions
                notice = found.notice
            } catch {
                guard !Task.isCancelled else { return }
                if let reason = SearchSetupReason(error) { setupError = reason } else { hasError = true }
            }
        }
    }
}

/// Minimal wrapping layout (rows that wrap left-to-right).
struct FlowLayout: Layout {
    var spacing: CGFloat = 6
    /// Gap between rows; the item spacing when nil.
    var lineSpacing: CGFloat?
    /// An item wider than the row takes the whole row, as a shrinking CSS flex item does, so the
    /// next item starts a row of its own.
    var fillWhenWider = false

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, widest: CGFloat = 0
        for subview in subviews {
            let size = fitted(subview, maxWidth: maxWidth)
            if x + size.width > maxWidth, x > 0 {
                x = 0
                y += rowHeight + (lineSpacing ?? spacing)
                rowHeight = 0
            }
            x += size.width + spacing
            widest = max(widest, x - spacing)
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: maxWidth == .infinity ? widest : maxWidth, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, rowHeight: CGFloat = 0
        for subview in subviews {
            let size = fitted(subview, maxWidth: bounds.width)
            if x + size.width > bounds.maxX, x > bounds.minX {
                x = bounds.minX
                y += rowHeight + (lineSpacing ?? spacing)
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }

    /// Natural size, wrapped to the row width when wider (long text pieces).
    private func fitted(_ subview: LayoutSubview, maxWidth: CGFloat) -> CGSize {
        let natural = subview.sizeThatFits(.unspecified)
        guard natural.width > maxWidth, maxWidth.isFinite else { return natural }
        let wrapped = subview.sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
        return fillWhenWider ? CGSize(width: maxWidth, height: wrapped.height) : wrapped
    }
}
