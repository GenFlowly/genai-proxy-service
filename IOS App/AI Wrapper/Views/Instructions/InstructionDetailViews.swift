import SwiftUI

// MARK: - Shared (instructionDetail.tsx)

enum InstructionLabels {
    static func role(_ role: String) -> String {
        switch role {
        case "OWNER": return L("instructionDetail.page.roleOwner")
        case "EDIT": return L("instructionDetail.page.roleEdit")
        default: return L("instructionDetail.page.roleView")
        }
    }

    static func usageSummary(_ usage: InstructionUsageResponse?) -> String {
        guard let usage, usage.usageCount > 0, let last = usage.lastUsedAt else { return L("instructionDetail.page.usageNever") }
        return L("instructionDetail.page.usageSummary", ["count": usage.usageCount, "date": MemoryLabels.dateOnly(last)])
    }
}

private extension AuthStore {
    /// The instruction's versions, newest first.
    func versions(of instructionId: String) -> [InstructionResponse] {
        customerInstructions.filter { $0.id == instructionId }.sorted { $0.version > $1.version }
    }
}

/// The emoji tile and name at the top of an instruction's card.
private struct InstructionCardHead: View {
    let instruction: InstructionResponse

    var body: some View {
        HStack(spacing: 12) {
            if let icon = instruction.icon, !icon.isEmpty {
                EmojiIcon(text: icon)
                    .frame(width: 44, height: 44)
                    .background(instruction.color.flatMap { $0.isEmpty ? nil : Color(hex: $0) } ?? AppTheme.surfaceInset)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
            }
            Text(instruction.name)
                .webText(20, 600, lineHeight: 26)
                .foregroundStyle(AppTheme.textPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct InstructionChips: View {
    let instruction: InstructionResponse

    var body: some View {
        if instruction.category?.isEmpty == false || instruction.tags?.isEmpty == false {
            FlowLayout(spacing: 6) {
                if let category = instruction.category, !category.isEmpty { DetailChip(text: category, accent: true) }
                ForEach(instruction.tags ?? [], id: \.self) { DetailChip(text: "#\($0)") }
            }
        }
    }
}

private struct InstructionStateView: View {
    let text: String
    var onBack: (() -> Void)?

    var body: some View {
        VStack(spacing: 12) {
            Text(text).webText(16, 600).foregroundStyle(AppTheme.textPrimary).multilineTextAlignment(.center)
            if let onBack { PillButton(label: L("instructionDetail.page.backToList"), style: .secondary, action: onBack) }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 64)
    }
}

// Longer instructions are clipped, with a button to show the rest.
private let clipChars = 600

// MARK: - Detail (InstructionDetailPage.tsx)

/// One instruction: its name, tags and text with one Edit action, then rows for who it is
/// shared with, how you used it and its versions. `version` shows an older version to
/// restore.
struct InstructionDetailView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var toasts: ToastCenter
    let instructionId: String
    var version: Int?

    @State private var usage: InstructionUsageResponse?
    @State private var usageLoading = true
    @State private var people: [SearchUserResponse]?
    @State private var showShare = false
    @State private var confirmDelete = false
    @State private var showFull = false
    @StateObject private var moderation = SharedItemModeration()

    private var versions: [InstructionResponse] { auth.versions(of: instructionId) }
    private var latest: InstructionResponse? { versions.first }
    private var sharedItem: SharedItem? { latest != nil && role != "OWNER" ? .instruction(instructionId) : nil }
    private var shown: InstructionResponse? { versions.first { $0.version == version && version != latest?.version } ?? latest }
    private var older: Bool { shown != nil && shown?.version != latest?.version }
    private var role: String { latest?.role ?? "VIEW" }
    private var canEdit: Bool { role != "VIEW" }
    private var canShare: Bool { canEdit && auth.canShare }

    private var sharingSummary: String {
        guard canEdit else { return L("instructionDetail.page.sharedWithYouView") }
        let others = (people ?? []).filter { $0.customerId != "PUBLIC" }
        if (people ?? []).contains(where: { $0.customerId == "PUBLIC" }) { return L("instructionDetail.page.everyone") }
        return others.isEmpty ? L("instructionDetail.page.onlyYou") : L("instructionDetail.page.youAndOthers", ["count": others.count])
    }

    var body: some View {
        DetailScaffold(
            title: L("instructionDetail.page.title"),
            subtitle: latest.map { _ in moderation.owner.map { L("moderation.sharedBy", ["name": $0.label]) } ?? InstructionLabels.role(role) },
            menuItems: menuItems,
            onLeading: router.openPageMenu,
            swipeBack: { router.navigate(.instructions) }
        ) {
            if let latest, let shown {
                if older {
                    DetailBanner(
                        text: L("instructionDetail.page.olderBanner", ["version": shown.version, "latest": latest.version]),
                        linkLabel: L("instructionDetail.page.backToLatest"),
                        onLink: { router.navigate(.instructionDetail(instructionId)) }
                    )
                }
                DetailCard {
                    InstructionCardHead(instruction: shown)
                    InstructionChips(instruction: shown)
                    let long = shown.instruction.count > clipChars
                    ReaderFriendlyMarkdownView(text: shown.instruction, options: MarkdownParser.Options(listIndent: 24))
                        .frame(maxHeight: long && !showFull ? 288 : nil, alignment: .top)
                        .clipped()
                        .mask(alignment: .top) {
                            LinearGradient(
                                stops: long && !showFull
                                    ? [.init(color: .black, location: 0.7), .init(color: .clear, location: 1)]
                                    : [.init(color: .black, location: 0), .init(color: .black, location: 1)],
                                startPoint: .top, endPoint: .bottom
                            )
                        }
                        .accessibilityIdentifier("instruction-text")
                    if long {
                        Button { showFull.toggle() } label: {
                            Text(L(showFull ? "instructionDetail.page.showLess" : "instructionDetail.page.showFull"))
                                .webText(14.5, 500)
                                .foregroundStyle(AppTheme.textPrimary)
                                .frame(minHeight: 40)
                        }
                        .buttonStyle(WebPressStyle())
                    }
                    DetailCardFoot(
                        note: L("instructionDetail.page.version", ["version": shown.version])
                            + (shown.createdAt.map { " · " + MemoryLabels.dateOnly($0) } ?? ""),
                        actionLabel: canEdit ? (older ? L("instructionDetail.page.restore", ["next": latest.version + 1]) : L("instructionDetail.page.edit")) : nil,
                        primary: older,
                        actionId: "instruction-edit"
                    ) {
                        router.navigate(.instructionEdit(instructionId, version: older ? shown.version : nil))
                    }
                }
                DetailRowsView(rows: [
                    DetailRowItem(
                        id: "sharing",
                        icon: "share-icon",
                        accent: true,
                        title: L("instructionDetail.page.sharing"),
                        summary: sharingSummary,
                        action: canShare ? { showShare = true } : nil
                    ),
                    DetailRowItem(
                        id: "usage",
                        icon: "chat-bubble",
                        title: L("instructionDetail.page.usage"),
                        summary: usageLoading ? L("instructionDetail.page.loading") : InstructionLabels.usageSummary(usage),
                        action: { router.navigate(.instructionUsage(instructionId)) }
                    ),
                    DetailRowItem(
                        id: "versions",
                        icon: "history",
                        title: L("instructionDetail.page.versions"),
                        summary: latest.createdAt.map { L("instructionDetail.page.versionsSummary", ["version": latest.version, "date": MemoryLabels.dateOnly($0)]) }
                            ?? L("instructionDetail.page.version", ["version": latest.version]),
                        action: { router.navigate(.instructionHistory(instructionId)) }
                    ),
                ])
            } else if auth.isInstructionsLoaded {
                InstructionStateView(text: L("instructionDetail.page.notFound")) { router.navigate(.instructions) }
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 64)
            }
        }
        .task(id: auth.customerId) {
            await auth.refreshInstructions()
            await load()
        }
        .webModal(isPresented: $showShare, title: L("common.shareModal.title")) {
            ShareModal(target: .instruction(instructionId), onClose: {
                showShare = false
                Task { await loadPeople() }
            })
        }
        .webConfirm(L("instructionDetail.instructionDetailPage.deleteConfirm"), isPresented: $confirmDelete) {
            Task { await delete() }
        }
        .task(id: sharedItem) { await moderation.load(item: sharedItem, auth: auth) }
        .sharedItemModerationDialogs(moderation) { router.navigate(.instructions) }
    }

    private var menuItems: [MobileHeaderMenuItem] {
        guard latest != nil else { return [] }
        var items: [MobileHeaderMenuItem] = []
        if canShare { items.append(MobileHeaderMenuItem(label: L("instructionDetail.instructionDetailPage.share")) { showShare = true }) }
        if role == "OWNER" { items.append(MobileHeaderMenuItem(label: L("instructionDetail.instructionDetailPage.delete")) { confirmDelete = true }) }
        return items + moderation.menuItems
    }

    private func load() async {
        guard let token = try? await auth.getAccessTokenSilently() else { return }
        usageLoading = true
        usage = try? await InstructionService.usage(token: token, instructionId: instructionId)
        usageLoading = false
        await loadPeople()
    }

    private func loadPeople() async {
        guard canEdit, let token = try? await auth.getAccessTokenSilently() else { return }
        people = try? await InstructionService.getInstructionSharedUsers(token: token, instructionId: instructionId)
    }

    private func delete() async {
        do {
            let token = try await auth.getAccessTokenSilently()
            try await InstructionService.deleteInstruction(token: token, instructionId: instructionId)
            await auth.refreshInstructions()
            router.navigate(.instructions)
        } catch {
            toasts.showToast(L("instructionDetail.instructionDetailPage.deleteFailedAlert"))
        }
    }
}

// MARK: - Edit (InstructionEditPage.tsx, InstructionDraftEditor.tsx)

/// Writing an instruction: a new one (`instructionId` nil), or your draft of one (`version`
/// restores an older one into it).
struct InstructionEditView: View {
    let instructionId: String?
    var version: Int?

    var body: some View {
        if let instructionId {
            InstructionDraftEditView(instructionId: instructionId, version: version)
        } else {
            InstructionCreateView()
        }
    }
}

private struct InstructionCreateView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var toasts: ToastCenter

    @State private var name = ""
    @State private var text = ""
    @State private var focused = false
    @State private var saving = false

    var body: some View {
        DetailScaffold(
            title: L("instructionDetail.page.newTitle"),
            backLabel: L("instructionDetail.page.backToList"),
            onLeading: { router.navigate(.instructions) },
            actions: AnyView(
                HStack(spacing: 12) {
                    PillButton(label: L("instructionDetail.page.cancel"), style: .secondary, disabled: saving, fullWidth: true) { router.navigate(.instructions) }
                    PillButton(
                        label: saving ? L("instructionDetail.instructionDetailPage.savingLabel") : L("instructionDetail.page.create"),
                        disabled: saving || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        fullWidth: true
                    ) { Task { await create() } }
                    .accessibilityIdentifier("instruction-save")
                }
            )
        ) {
            InputTextWithHint(
                hint: L("instructionDetail.instructionDetailPage.nameHint"),
                placeholder: L("instructionDetail.instructionDetailPage.namePlaceholder"),
                text: $name
            )
            InstructionTextEditor(text: $text, focused: $focused)
                .accessibilityIdentifier("instruction-edit-text")
        }
    }

    private func create() async {
        saving = true
        defer { saving = false }
        do {
            let token = try await auth.getAccessTokenSilently()
            let response = try await InstructionService.createInstruction(
                token: token,
                request: CreateInstructionRequest(instruction: text, instructionName: name.isEmpty ? nil : name)
            )
            auth.updateInstruction(response)
            toasts.showToast(L("instructionDetail.page.saved", ["version": response.version]))
            await auth.refreshInstructions()
            router.navigate(.instructionDetail(response.id))
        } catch {
            toasts.showToast(ModerationRefusal(error: error) == .contentBlocked
                ? L("moderation.saveRefusedByFilter")
                : L("instructionDetail.instructionDetailPage.saveFailedAlert"))
        }
    }
}

/// The instruction's text in the composer's editor.
private struct InstructionTextEditor: View {
    @Binding var text: String
    @Binding var focused: Bool

    var body: some View {
        ComposerTextView(
            text: $text,
            isFocused: $focused,
            focusRequest: 0,
            focusEndRequest: 0,
            editorInsets: UIEdgeInsets(top: 2, left: 2, bottom: 2, right: 2),
            onChange: { _ in },
            onPasteImages: { _ in }
        )
        .frame(height: 360)
        .background(AppTheme.composerEditorBackground)
        .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
        .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(focused ? AppTheme.primary : AppTheme.border, lineWidth: 1.5))
    }
}

/// Editing an instruction you may change: every edit saves your draft a moment later, and
/// Commit (with an optional message) makes it the next version, the one chats and agents use.
private struct InstructionDraftEditView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var toasts: ToastCenter
    let instructionId: String
    var version: Int?

    private struct Replacing: Equatable {
        let version: Int
        let rev: Int
    }

    @StateObject private var autosave = DraftAutosave<InstructionSnapshot>()
    @State private var snapshot: InstructionSnapshot?
    @State private var draftBase: Int?
    @State private var replacing: Replacing?
    @State private var confirmingDiscard = false
    @State private var message = ""
    @State private var committing = false
    @State private var error: String?
    @State private var focused = false

    private var latest: InstructionResponse? { auth.versions(of: instructionId).first }
    private var published: InstructionSnapshot? { latest.map { InstructionSnapshot(name: $0.name, instruction: $0.instruction) } }
    private var changed: Bool { snapshot != nil && snapshot != published }

    var body: some View {
        DetailScaffold(
            title: L("instructionDetail.page.editTitle"),
            subtitle: latest?.name,
            backLabel: L("instructionDetail.page.back"),
            onLeading: back,
            actions: latest.flatMap { latest in snapshot.map { snapshot in AnyView(
                HStack(spacing: 12) {
                    PillButton(label: L("versionDraft.back"), style: .secondary, disabled: committing, fullWidth: true, action: back)
                    PillButton(
                        label: committing ? L("versionDraft.committing") : L("versionDraft.commit", ["version": latest.version + 1]),
                        disabled: committing || !changed || snapshot.instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        fullWidth: true
                    ) { Task { await commit() } }
                    .accessibilityIdentifier("instruction-draft-commit")
                }
            ) } }
        ) {
            if let latest, let snapshot {
                if let replacing {
                    VersionNotice(text: L("versionDraft.restoreConfirm", ["version": replacing.version]), id: "instruction-draft-replace-notice") {
                        VersionTextButton(label: L("versionDraft.restoreYes"), id: "instruction-draft-replace") { Task { await replaceDraft() } }
                        VersionTextButton(label: L("versionDraft.keepDraft"), id: "instruction-draft-keep") { self.replacing = nil }
                    }
                }
                InputTextWithHint(
                    hint: L("instructionDetail.instructionDetailPage.nameHint"),
                    placeholder: L("instructionDetail.instructionDetailPage.namePlaceholder"),
                    text: Binding(get: { snapshot.name }, set: { update(InstructionSnapshot(name: $0, instruction: snapshot.instruction)) })
                )
                InstructionTextEditor(
                    text: Binding(get: { snapshot.instruction }, set: { update(InstructionSnapshot(name: snapshot.name, instruction: $0)) }),
                    focused: $focused
                )
                .accessibilityIdentifier("instruction-draft-text")
                status(latest)
                if let shown = error
                    ?? (autosave.status == .failed ? autosave.error : nil)
                    ?? VersionLabels.staleWarning(draftBase: draftBase, published: latest.version) {
                    Text(shown).webText(14, lineHeight: 20).foregroundStyle(AppTheme.danger).padding(.horizontal, 4)
                        .accessibilityIdentifier("instruction-draft-error")
                }
                InputTextWithHint(placeholder: L("versionDraft.message"), text: $message)
                    .accessibilityIdentifier("instruction-draft-message")
                Text(L("versionDraft.hint", ["version": latest.version + 1]))
                    .webText(12.5, lineHeight: 18).foregroundStyle(AppTheme.textMuted).padding(.horizontal, 4)
            } else if latest == nil && auth.isInstructionsLoaded {
                InstructionStateView(text: L("instructionDetail.page.notFound")) { router.navigate(.instructions) }
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 64)
            }
        }
        .onAppear {
            if latest?.role == "VIEW" { router.navigate(.instructionDetail(instructionId)) }
        }
        .task(id: auth.customerId) {
            if latest == nil { await auth.refreshInstructions() }
        }
        // Opens once the instruction is known: a cold start signs in and lists them first.
        .task(id: latest != nil) {
            if latest != nil && snapshot == nil { await load() }
        }
        .onDisappear { autosave.leave() }
    }

    private func status(_ latest: InstructionResponse) -> some View {
        FlowLayout(spacing: 12, lineSpacing: 0) {
            Text(VersionLabels.draftStatus(changed: changed, draftBase: draftBase, published: latest.version))
                .webText(13.5, changed ? 600 : 400)
                .foregroundStyle(changed ? AppTheme.textPrimary : AppTheme.textMuted)
                .frame(minHeight: 36)
            if let saveState = VersionLabels.saveState(autosave.status) {
                Text(saveState).webText(13.5).foregroundStyle(autosave.status == .failed ? AppTheme.danger : AppTheme.textMuted)
                    .frame(minHeight: 36)
            }
            if autosave.hasDraft {
                if confirmingDiscard {
                    Text(L("versionDraft.discardConfirm")).webText(13.5).foregroundStyle(AppTheme.textPrimary)
                        .frame(minHeight: 36)
                    VersionTextButton(label: L("versionDraft.discardYes"), id: "instruction-draft-discard-confirm") { Task { await discard() } }
                    VersionTextButton(label: L("versionDraft.cancel")) { confirmingDiscard = false }
                } else {
                    VersionTextButton(label: L("versionDraft.discard"), id: "instruction-draft-discard") { confirmingDiscard = true }
                }
            }
        }
        .frame(minHeight: 36)
        .padding(.horizontal, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("instruction-draft-status")
    }

    private func update(_ next: InstructionSnapshot) {
        snapshot = next
        autosave.schedule(next)
    }

    private func configureAutosave() {
        let id = instructionId
        let auth = auth
        autosave.save = { snapshot, baseVersion, rev in
            let token = try await auth.getAccessTokenSilently()
            let saved = try await VersioningService.saveDraft(
                token: token, type: "instructions", id: id,
                request: SaveDraftRequest(baseVersion: baseVersion, rev: rev, snapshot: snapshot)
            )
            return saved.draft?.rev
        }
        autosave.discard = { rev in
            let token = try await auth.getAccessTokenSilently()
            try await VersioningService.discardDraft(token: token, type: "instructions", id: id, rev: rev)
        }
        let published = published
        autosave.matchesPublished = { $0 == published }
    }

    private func open(_ state: DraftState<InstructionSnapshot>) {
        let saved = state.draft != nil ? state.snapshot : nil
        snapshot = saved ?? published
        draftBase = saved != nil ? state.draft?.baseVersion : nil
        autosave.reset(baseVersion: state.draft?.baseVersion ?? state.publishedVersion, rev: state.draft?.rev, snapshot: saved)
    }

    private func load() async {
        guard let latest else { return }
        configureAutosave()
        let restoreFrom = version.flatMap { $0 != latest.version ? $0 : nil }
        do {
            let token = try await auth.getAccessTokenSilently()
            let state = try await VersioningService.draft(token: token, type: "instructions", id: instructionId, as: InstructionSnapshot.self)
            if let restoreFrom {
                if let draft = state.draft {
                    open(state)
                    replacing = Replacing(version: restoreFrom, rev: draft.rev)
                } else {
                    open(try await VersioningService.restore(
                        token: token, type: "instructions", id: instructionId,
                        request: RestoreVersionRequest(version: restoreFrom, rev: nil), as: InstructionSnapshot.self
                    ))
                }
            } else {
                open(state)
            }
        } catch {
            self.error = error.localizedDescription
            open(DraftState(publishedVersion: latest.version))
        }
    }

    private func commit() async {
        guard let snapshot, let latest else { return }
        committing = true
        error = nil
        defer { committing = false }
        do {
            autosave.schedule(snapshot)
            guard let rev = try await autosave.flush() else {
                throw DraftSaveFailed(message: L("versionDraft.nothingToCommit", ["version": latest.version]))
            }
            let token = try await auth.getAccessTokenSilently()
            let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
            let committed = try await VersioningService.commit(
                token: token, type: "instructions", id: instructionId,
                request: CommitDraftRequest(rev: rev, message: trimmed.isEmpty ? nil : trimmed)
            )
            autosave.reset(baseVersion: committed.version, rev: nil)
            toasts.showToast(L("versionDraft.committed", ["version": committed.version]))
            await auth.refreshInstructions()
            router.navigate(.instructionDetail(instructionId))
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func discard() async {
        guard let latest else { return }
        error = nil
        do {
            let rev = try await autosave.flush()
            let token = try await auth.getAccessTokenSilently()
            try await VersioningService.discardDraft(token: token, type: "instructions", id: instructionId, rev: rev)
            open(DraftState(publishedVersion: latest.version))
            confirmingDiscard = false
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func replaceDraft() async {
        guard let replacing else { return }
        do {
            let token = try await auth.getAccessTokenSilently()
            open(try await VersioningService.restore(
                token: token, type: "instructions", id: instructionId,
                request: RestoreVersionRequest(version: replacing.version, rev: replacing.rev), as: InstructionSnapshot.self
            ))
        } catch {
            self.error = error.localizedDescription
        }
        self.replacing = nil
    }

    private func back() {
        autosave.leave()
        router.navigate(.instructionDetail(instructionId))
    }
}

// MARK: - Versions (InstructionHistoryPage.tsx)

/// An instruction's versions on their own page: compare any two, restore one into your draft.
struct InstructionHistoryView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    let instructionId: String

    var body: some View {
        let latest = auth.versions(of: instructionId).first
        DetailScaffold(
            title: L("instructionDetail.page.versions"),
            subtitle: latest?.name,
            backLabel: L("instructionDetail.page.back"),
            onLeading: { router.navigate(.instructionDetail(instructionId)) }
        ) {
            if let latest {
                VersionHistoryView(
                    type: "instructions",
                    entityId: instructionId,
                    editable: latest.role != "VIEW",
                    onRestored: { _ in router.navigate(.instructionEdit(instructionId)) },
                    onOpenDraft: { router.navigate(.instructionEdit(instructionId)) },
                    onView: { router.navigate(.instructionDetail(instructionId, version: $0)) }
                )
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 64)
            }
        }
        .task(id: auth.customerId) { await auth.refreshInstructions() }
    }
}

// MARK: - Used in (InstructionUsedInPage.tsx)

/// Your conversations that used an instruction, newest first.
struct InstructionUsedInView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var conversation: ConversationStore
    let instructionId: String

    @State private var usage: InstructionUsageResponse?
    @State private var failed = false

    var body: some View {
        let omitted = usage?.omitted ?? 0
        let deleted = usage.map { omitted == 0 ? max(0, $0.usageCount - $0.conversations.count) : 0 } ?? 0
        DetailScaffold(
            title: L("instructionDetail.page.usedIn"),
            subtitle: usage.map { InstructionLabels.usageSummary($0) },
            backLabel: L("instructionDetail.page.back"),
            onLeading: { router.navigate(.instructionDetail(instructionId)) }
        ) {
            DetailIntro(text: L("instructionDetail.page.usedInIntro"))
            if let usage {
                if usage.conversations.isEmpty {
                    Text(L("instructionDetail.page.usageNever")).webText(14).foregroundStyle(AppTheme.textMuted).frame(maxWidth: .infinity).padding(.top, 40)
                } else {
                    ConversationListView(
                        items: usage.conversations.map { item in
                            ConversationItem(
                                id: item.conversationId,
                                title: item.title,
                                meta: item.firstUsedAt.map { L("instructionDetail.page.firstUsed", ["date": MemoryLabels.dateOnly($0)]) }
                            )
                        },
                        untitled: L("memoryPage.changes.untitledConversation"),
                        deleted: L("memoryPage.changes.deletedConversation"),
                        onOpen: { id in
                            router.navigate(.chat)
                            Task { await conversation.loadConversation(id) }
                        }
                    )
                }
                if omitted > 0 { DetailIntro(text: L("instructionDetail.page.showingNewest", ["count": usage.conversations.count])) }
                if deleted > 0 { DetailIntro(text: L("instructionDetail.page.deletedMore", ["count": deleted])) }
            } else {
                Text(L(failed ? "instructionDetail.page.usageFailed" : "instructionDetail.page.loading"))
                    .webText(14).foregroundStyle(AppTheme.textMuted).frame(maxWidth: .infinity).padding(.top, 40)
            }
        }
        .task(id: instructionId) {
            guard let token = try? await auth.getAccessTokenSilently() else { return }
            do {
                usage = try await InstructionService.usage(token: token, instructionId: instructionId)
            } catch {
                failed = true
            }
        }
    }
}
