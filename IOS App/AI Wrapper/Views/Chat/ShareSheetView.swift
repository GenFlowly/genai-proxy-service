import SwiftUI

/// Mirrors the web ShareModal: PRIVATE / PUBLIC (view-only: the server refuses EDIT for the
/// link) / SPECIFIC (search users, per-user VIEW·EDIT). After saving a non-private share, the conversation's
/// `<WEB_APP_URL>/chat/<id>` link goes on the clipboard, like the web.
struct ShareModal: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var toasts: ToastCenter

    /// The people who have access may be others now. It can come after the sheet was closed.
    let onPeopleChange: () -> Void
    let onClose: () -> Void

    @StateObject private var model: ShareSheetModel
    @State private var searchTerm = ""
    @State private var searchResults: [SearchUserResponse] = []
    @State private var isSearching = false
    @State private var searchTask: Task<Void, Never>?
    @State private var isSearchFocused = false
    @State private var blockingUser: SearchUserResponse?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private static let contentRulesURL = AppConfig.webAppURL.appendingPathComponent("content-rules")
    private static var searchFont: UIFont { DSFont.uiArial(15.2) }

    init(target: SharedItem, isOwner: Bool, onPeopleChange: @escaping () -> Void, onClose: @escaping () -> Void) {
        self.init(model: ShareSheetModel(item: target, isOwner: isOwner), onPeopleChange: onPeopleChange, onClose: onClose)
    }

    init(model: @autoclosure @escaping () -> ShareSheetModel, onPeopleChange: @escaping () -> Void, onClose: @escaping () -> Void) {
        self.onPeopleChange = onPeopleChange
        self.onClose = onClose
        _model = StateObject(wrappedValue: model())
    }

    var body: some View {
        Group {
            switch model.phase {
            case .loading:
                Text(L("common.shareModal.loading"))
                    .webText(16)
                    .foregroundStyle(AppTheme.textPrimary)
                    .frame(maxWidth: .infinity)
                    .padding(20)
            case .failed:
                VStack(alignment: .leading, spacing: 24) {
                    Text(L("common.shareModal.loadFailed")).webText(16, lineHeight: 24).foregroundStyle(AppTheme.textPrimary)
                    HStack(spacing: 12) {
                        PillButton(label: L("common.shareModal.cancel"), style: .secondary, action: onClose)
                        PillButton(label: L("common.shareModal.tryAgain")) { Task { await model.load(auth: auth) } }
                            .accessibilityIdentifier("share-load-retry")
                    }
                    .frame(maxWidth: .infinity, alignment: .trailing)
                }
            case .loaded:
                VStack(alignment: .leading, spacing: 24) {
                    // The rows are 12pt apart, and each reaches halfway into the gaps around it, so a
                    // tap between two rows still picks one.
                    VStack(alignment: .leading, spacing: 0) {
                        radio(L("common.shareModal.notSharedPrivate"), .privateMode)
                        radio(L("common.shareModal.makePublicToEveryone"), .publicMode)
                        radio(L("common.shareModal.shareWithOnlySomeUsers"), .specific)
                    }
                    .padding(.vertical, -Self.radioGap / 2)
                    if model.mode == .publicMode { publicSection }
                    if model.mode == .specific { specificSection }
                    Text(SupportForm.linked(L("common.shareModal.rulesNote"), tag: "rules", to: Self.contentRulesURL))
                        .webText(13, lineHeight: 18)
                        .foregroundStyle(AppTheme.textMuted)
                        .tint(AppTheme.primary)
                    actions
                }
            }
        }
        .task { await model.load(auth: auth) }
        .onAppear { model.isOpen = true }
        .onDisappear { model.isOpen = false }
        .webConfirm(blockingUser.map { L("common.shareModal.blockConfirm", ["name": "@\($0.username)"]) }, isPresented: Binding(
            get: { blockingUser != nil },
            set: { if !$0 { blockingUser = nil } }
        )) {
            if let user = blockingUser { Task { await model.block(user, auth: auth, toasts: toasts, onPeopleChange: onPeopleChange) } }
        }
    }

    private static let radioGap: CGFloat = 12

    private func radio(_ title: String, _ value: ShareSheetModel.VisibilityMode) -> some View {
        Button { model.mode = value } label: {
            HStack(spacing: 8) {
                NativeRadioMark(isOn: model.mode == value, size: DSFont.scaledSize(18))
                Text(title)
                    .webText(16)
                    .foregroundStyle(AppTheme.textPrimary)
                    .multilineTextAlignment(.leading)
            }
            .padding(.vertical, Self.radioGap / 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(model.mode == value ? .isSelected : [])
    }

    /// `.publicSection`: padding 15, a bottom border, margin below.
    private var publicSection: some View {
        HStack(spacing: 10) {
            Text(L("common.shareModal.roleForEveryone")).webText(16).foregroundStyle(AppTheme.textPrimary)
            Text(L("common.shareModal.view")).webText(16).foregroundStyle(AppTheme.textPrimary)
                .accessibilityIdentifier("share-public-role")
        }
        .padding(.vertical, 15)
        .padding(.bottom, 1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { Rectangle().fill(AppTheme.border).frame(height: 1) }
        .padding(.bottom, 15)
    }

    private static var roleFont: UIFont { DSFont.uiArial(13.6) }

    /// A `<select>` is as wide as its widest option, plus the native insets and the box's.
    private var roleSelectWidth: CGFloat {
        let widest = [L("common.shareModal.view"), L("common.shareModal.edit")]
            .map { ($0 as NSString).size(withAttributes: [.font: Self.roleFont]).width }
            .max() ?? 0
        return ceil(widest + 4 + 12) + (4 + 1) * 2
    }

    /// `.roleSelect`: padding 2/4, 1pt border, radius 4, 0.85rem, no background of its own
    /// (`--color-background-primary` is undefined).
    private func rolePicker(selection: String, onChange: @escaping (String) -> Void) -> some View {
        Menu {
            Button(L("common.shareModal.view")) { onChange("VIEW") }
            Button(L("common.shareModal.edit")) { onChange("EDIT") }
        } label: {
            NativeSelectLabel(
                text: selection == "EDIT" ? L("common.shareModal.edit") : L("common.shareModal.view"),
                font: Self.roleFont,
                horizontalPadding: 4
            )
            .padding(1)
            .frame(width: roleSelectWidth, height: DSFont.scaledSize(23))
            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(AppTheme.border, lineWidth: 1))
            .contentShape(Rectangle())
        }
    }

    private var specificSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            WebInputField(text: $searchTerm, isFocused: $isSearchFocused, font: Self.searchFont)
                .accessibilityLabel(L("common.shareModal.searchUsernamePlaceholder"))
                .inputPlaceholder(L("common.shareModal.searchUsernamePlaceholder"), isEmpty: searchTerm.isEmpty, font: Self.searchFont)
                .padding(.horizontal, 13)
                .frame(height: DSFont.scaledSize(35))
                .background(AppTheme.surfaceInset)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(isSearchFocused ? AppTheme.primary : AppTheme.border, lineWidth: 1))
                .onChange(of: searchTerm) { _, value in scheduleSearch(value) }

            if isSearching {
                Text(L("common.shareModal.searching")).webText(13.6).foregroundStyle(AppTheme.textPrimary)
            }
            if !searchResults.isEmpty {
                VStack(spacing: 4) {
                    ForEach(searchResults) { user in
                        Button { addUser(user) } label: {
                            Text(joining: Text(verbatim: user.username).bold(), Text(user.name.map { " (\($0))" } ?? ""))
                                .webText(14.4)
                                .foregroundStyle(AppTheme.textPrimary)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(WebPressStyle())
                    }
                }
                .padding(1)
                .background(AppTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.border, lineWidth: 1))
                .padding(.top, 4)
            }
            if searchResults.isEmpty, searchTerm.count >= 3, !isSearching {
                Text(L("common.shareModal.noUsersFound", ["searchTerm": searchTerm])).webText(13.6).foregroundStyle(AppTheme.textPrimary)
            }
            if !model.selectedUsers.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L("common.shareModal.sharedWith")).webText(14.4, 500).foregroundStyle(AppTheme.textPrimary)
                    // At the accessibility sizes a chip's name, role and menu flow onto lines of
                    // their own as they need: squeezed onto one, the name breaks mid-word.
                    let chip = dynamicTypeSize.isAccessibilitySize
                        ? AnyLayout(FlowLayout(spacing: 6))
                        : AnyLayout(HStackLayout(spacing: 6))
                    WebFlowLayout(spacing: 8) {
                        ForEach(model.selectedUsers) { user in
                            chip {
                                Text(user.username).webText(13.6).foregroundStyle(AppTheme.textPrimary)
                                rolePicker(selection: user.role ?? "VIEW") { model.setRole(user, $0) }
                                Menu {
                                    Button(L("common.shareModal.remove")) { model.selectedUsers.removeAll { $0.customerId == user.customerId } }
                                    Button(L("common.shareModal.block", ["name": "@\(user.username)"]), role: .destructive) { blockingUser = user }
                                } label: {
                                    Text("⋯").webText(arial: 17.6, lineHeight: 17.6).foregroundStyle(AppTheme.textPrimary)
                                        .frame(minWidth: 24, minHeight: 24)
                                        .contentShape(Rectangle())
                                }
                                .accessibilityLabel(L("common.shareModal.moreActions", ["name": "@\(user.username)"]))
                                .accessibilityIdentifier("share-user-menu-\(user.customerId)")
                            }
                            .padding(.horizontal, 10 + 1)
                            .padding(.vertical, 4 + 1)
                            .background(AppTheme.overlayHover)
                            .clipShape(RoundedRectangle(cornerRadius: 16))
                            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(AppTheme.border, lineWidth: 1))
                        }
                    }
                }
                .padding(.top, 8)
            }
        }
        .padding(.leading, 26)
    }

    private var actions: some View {
        HStack(spacing: 12) {
            PillButton(label: L("common.shareModal.cancel"), style: .secondary, disabled: model.isSaving, action: onClose)
            PillButton(
                label: model.isSaving ? L("common.shareModal.saving") : L("common.shareModal.save"),
                disabled: model.isSaving || model.isBlocking || (model.mode == .specific && model.selectedUsers.isEmpty)
            ) {
                Task { await save() }
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.top, 16 + 1)
        .overlay(alignment: .top) { Rectangle().fill(AppTheme.border).frame(height: 1) }
        .padding(.top, 16)
    }

    // MARK: - Data

    private func scheduleSearch(_ query: String) {
        searchTask?.cancel()
        guard query.count >= 3 else {
            searchResults = []
            return
        }
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard !Task.isCancelled, let token = try? await auth.getAccessTokenSilently() else { return }
            isSearching = true
            let results = await UserService.searchUserByUsername(token: token, username: query)
            if !Task.isCancelled {
                searchResults = results
                isSearching = false
            }
        }
    }

    private func addUser(_ user: SearchUserResponse) {
        model.add(user)
        searchTerm = ""
        searchResults = []
    }

    private func save() async {
        await model.save(auth: auth, toasts: toasts, onPeopleChange: onPeopleChange, onClose: onClose) { hasAccess in
            toasts.showToast(L("conversation.conversationHeader.shareSettingsUpdated"))
            if case .conversation(let id) = model.item {
                if hasAccess {
                    // The link is what the user shares next — put it on the clipboard.
                    let link = AppConfig.webAppURL.appendingPathComponent("chat").appendingPathComponent(id).absoluteString
                    UIPasteboard.general.string = link // nosemgrep: ios-pasteboard-general -- a share link the person sends to someone else, from any of their devices; it holds no content (UA-712)
                    toasts.showToast(L("conversation.conversationHeader.urlCopiedToClipboard"))
                }
            }
        }
    }
}
