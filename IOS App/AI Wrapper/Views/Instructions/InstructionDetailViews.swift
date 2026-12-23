import SwiftUI

// MARK: - Shared

private extension AuthStore {
    /// The instruction as the list has it now: its latest version.
    func versions(of instructionId: String) -> [InstructionResponse] {
        customerInstructions.filter { $0.id == instructionId }
    }
}

private struct InstructionStateView: View {
    let text: String
    var onBack: (() -> Void)?

    var body: some View {
        VStack(spacing: 12) {
            Text(text).webText(16, 600).foregroundStyle(AppTheme.textPrimary).multilineTextAlignment(.center)
            if let onBack { PillButton(label: L("instructionsPage.backToList"), style: .secondary, action: onBack) }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 64)
    }
}

/// What a part box shows, from what the instruction's response says of its part.
struct PartBoxContent: Equatable {
    var name: String
    var owner: String
    var unavailable: Bool
    var ownership: PartOwnership
    var latestVersion: Int?
    var text: String

    init(partId: String, ref: InstructionPartRef?) {
        name = ref?.name ?? ""
        unavailable = ref?.unavailable == true
        ownership = PartOwnership.of(role: ref?.role, visibility: ref?.visibility)
        if ref == nil {
            owner = ""
        } else {
            owner = unavailable ? PartLabels.unavailableOwner(creatorName: ref?.creatorName) : PartLabels.owner(ownership, creatorName: ref?.creatorName)
        }
        latestVersion = ref?.latestVersion
        text = ref?.text ?? ""
    }
}

// MARK: - The sheet (InstructionSheet.tsx)

/// The instruction as one document: its name, a line about its version, the text in the reading
/// face with its part boxes, and the foot with the word count.
struct InstructionSheetContent: View {
    let snapshot: InstructionSnapshot
    let parts: [InstructionPartRef]
    let meta: String
    /// A past version: only the boxes' names link.
    var record = false
    var onOpenPart: ((String) -> Void)?
    let testId: String

    private var words: Int {
        snapshot.blocks.reduce(0) { sum, block in
            switch block {
            case .text(let text), .newPart(_, let text): return sum + InstructionText.countWords(text)
            case .part(let partId, _): return sum + InstructionText.countWords(PartBoxContent(partId: partId, ref: parts.first { $0.partId == partId }).text)
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            let name = snapshot.name.trimmingCharacters(in: .whitespacesAndNewlines)
            Text(name.isEmpty ? L("instructionsPage.untitled") : name)
                .webText(serif: 24, 600, lineHeight: 30)
                .foregroundStyle(name.isEmpty ? AppTheme.textMuted : AppTheme.textPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("\(testId)-title")
            Text(meta)
                .webText(13)
                .foregroundStyle(AppTheme.textMuted)
                .padding(.bottom, 8)
                .accessibilityIdentifier("\(testId)-meta")
            ForEach(Array(snapshot.blocks.enumerated()), id: \.offset) { index, block in
                blockView(block, index: index)
            }
            foot
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(testId)
    }

    @ViewBuilder
    private func blockView(_ block: InstructionBlock, index: Int) -> some View {
        switch block {
        case .text(let text):
            if !text.isEmpty {
                SheetTextView(text: .constant(text), accessibilityLabel: L("instructionsPage.sheet.editorLabel"), testId: "\(testId)-text-\(index)")
            }
        case .part(let partId, let version):
            let content = PartBoxContent(partId: partId, ref: parts.first { $0.partId == partId })
            PartBoxView(
                name: content.name,
                owner: content.owner,
                unavailable: content.unavailable,
                version: version,
                latestVersion: content.latestVersion,
                savedText: content.text,
                readOnly: record,
                pinnedNote: content.ownership == .public && version != nil,
                onOpenPart: onOpenPart.map { open in { open(partId) } },
                testId: "part-box-\(index)"
            )
            .padding(.vertical, 8)
        case .newPart(let name, let text):
            PartBoxView(name: name, owner: PartLabels.owner(.yours, creatorName: nil), savedText: text, readOnly: true, testId: "part-box-\(index)")
                .padding(.vertical, 8)
        }
    }

    private var foot: some View {
        let boxes = InstructionText.boxCount(snapshot.blocks)
        return HStack {
            if words > 0 {
                Text(L("instructionsPage.sheet.words", ["count": words]) + (boxes > 0 ? " · " + L("instructionsPage.sheet.parts", ["count": boxes]) : ""))
                    .webText(13)
                    .foregroundStyle(AppTheme.textMuted)
                    .accessibilityIdentifier("\(testId)-words")
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: 32)
        .padding(.top, 8)
    }
}

// MARK: - The page (InstructionWorkspace.tsx on a phone)

/// One instruction on a phone, as the web's phone layout: the sheet full width, then the rows
/// Details, Usage and Versions, each opening its own page or dialog. `version` shows a past
/// version, read-only.
struct InstructionDetailView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var toasts: ToastCenter
    @EnvironmentObject var ai: AIStore
    @EnvironmentObject var conversation: ConversationStore
    let instructionId: String
    var version: Int?

    @State private var usage: InstructionUsageResponse?
    @State private var people: [SearchUserResponse]?
    @State private var past: InstructionResponse?
    @State private var pastFailed = false
    @State private var showShare = false
    @State private var confirmDelete = false
    @StateObject private var moderation = SharedItemModeration()

    private var latest: InstructionResponse? { auth.customerInstructions.first { $0.id == instructionId } }
    private var role: String { latest?.role ?? "VIEW" }
    private var canEdit: Bool { role != "VIEW" }
    private var committed: Bool { (latest?.version ?? 0) > 0 }
    private var canShare: Bool { canEdit && auth.canShare && committed }
    private var older: Int? { version.flatMap { $0 != latest?.version ? $0 : nil } }
    private var sharedItem: SharedItem? { latest != nil && role != "OWNER" ? .instruction(instructionId) : nil }

    private var createdBy: String {
        role == "OWNER" ? (auth.customerName.flatMap { $0.isEmpty ? nil : $0 } ?? L("instructionsPage.dock.you")) : moderation.owner?.label ?? ""
    }

    private var sharing: String { InstructionLabels.sharingSummary(role: role, shares: people) }

    private var displayName: String {
        guard let latest else { return L("instructionsPage.title") }
        let name = latest.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? L("instructionsPage.untitled") : name
    }

    var body: some View {
        DetailScaffold(
            title: displayName,
            menuItems: menuItems,
            onLeading: router.openPageMenu,
            actions: latest.map { actions($0) }
        ) {
            if let latest {
                if let older {
                    DetailBanner(
                        text: L("instructionsPage.sheet.olderBanner", ["version": older, "latest": latest.version]),
                        linkLabel: L("instructionsPage.sheet.backToLatest"),
                        onLink: { router.navigate(.instructionDetail(instructionId)) }
                    )
                    if let past {
                        InstructionSheetContent(
                            snapshot: InstructionSnapshot(name: past.name, blocks: past.content),
                            parts: past.parts ?? [],
                            meta: L("instructionsPage.sheet.metaVersion", ["version": past.version, "date": MemoryLabels.dateOnly(past.createdAt)]),
                            record: true,
                            testId: "instruction-sheet"
                        )
                    } else {
                        Text(L(pastFailed ? "instructionsPage.sheet.versionFailed" : "instructionsPage.sheet.loadingVersion", ["version": older]))
                            .webText(14).foregroundStyle(AppTheme.textMuted).frame(maxWidth: .infinity).padding(.top, 40)
                    }
                } else {
                    if !canEdit {
                        DetailBanner(text: L("instructionsPage.sheet.readOnly"))
                    }
                    InstructionSheetContent(
                        snapshot: InstructionSnapshot(name: latest.name, blocks: latest.content),
                        parts: latest.parts ?? [],
                        meta: meta(latest),
                        testId: "instruction-sheet"
                    )
                    InstructionDockRows(
                        instruction: latest,
                        sharing: sharing,
                        usage: usage,
                        draftChanges: nil,
                        onManageSharing: canShare ? { showShare = true } : nil
                    )
                }
            } else if auth.isInstructionsLoaded {
                InstructionStateView(text: L("instructionsPage.notFound")) { router.navigate(.instructions) }
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 64)
            }
        }
        .task(id: auth.customerId) {
            await auth.refreshInstructions()
            await load()
        }
        .task(id: older) { await loadPast() }
        .onAppear { InstructionsPageView.remember(instructionId, customerId: auth.customerId) }
        .webModal(isPresented: $showShare, title: L("common.shareModal.title")) {
            ShareModal(target: .instruction(instructionId), onClose: {
                showShare = false
                Task { await loadPeople() }
            })
        }
        .webConfirm(L("instructionsPage.sheet.deleteConfirm"), isPresented: $confirmDelete) {
            Task { await delete() }
        }
        .task(id: sharedItem) { await moderation.load(item: sharedItem, auth: auth) }
        .sharedItemModerationDialogs(moderation) { router.navigate(.instructions) }
    }

    private func meta(_ instruction: InstructionResponse) -> String {
        guard instruction.version > 0 else { return L("instructionsPage.sheet.metaNew") }
        return L("instructionsPage.sheet.metaCommitted", [
            "version": instruction.version, "date": InstructionLabels.committedWhen(instruction.createdAt), "name": createdBy,
        ])
    }

    /// Use in a new chat once committed, and Edit for someone who may change it.
    private func actions(_ instruction: InstructionResponse) -> AnyView {
        AnyView(
            HStack(spacing: 12) {
                if instruction.version > 0 {
                    PillButton(label: L("instructionsPage.sheet.useInNewChat"), icon: "chat-bubble", style: .secondary, fullWidth: true) {
                        useInNewChat(instruction)
                    }
                    .accessibilityIdentifier("instruction-use-in-chat")
                }
                if canEdit {
                    PillButton(label: L("instructionDetail.page.edit"), fullWidth: true) {
                        router.navigate(.instructionEdit(instructionId))
                    }
                    .accessibilityIdentifier("instruction-edit")
                }
            }
        )
    }

    private var menuItems: [MobileHeaderMenuItem] {
        guard latest != nil else { return [] }
        var items: [MobileHeaderMenuItem] = []
        if committed { items.append(MobileHeaderMenuItem(label: L("versionHistory.title")) { router.navigate(.instructionHistory(instructionId)) }) }
        if role == "OWNER", committed { items.append(MobileHeaderMenuItem(label: L("instructionsPage.sheet.deleteInstruction"), destructive: true) { confirmDelete = true }) }
        return items + moderation.menuItems
    }

    private func useInNewChat(_ instruction: InstructionResponse) {
        ai.selectedInstructionId = instruction.id
        ai.systemPrompt = instruction.instruction
        conversation.resetConversation()
        router.navigate(.chat)
    }

    private func load() async {
        guard committed, let token = try? await auth.getAccessTokenSilently() else { return }
        usage = try? await InstructionService.usage(token: token, instructionId: instructionId)
        await loadPeople()
    }

    private func loadPast() async {
        past = nil
        pastFailed = false
        guard let older, let token = try? await auth.getAccessTokenSilently() else { return }
        do {
            past = try await InstructionService.getInstructionVersion(token: token, instructionId: instructionId, version: older)
        } catch {
            pastFailed = true
        }
    }

    private func loadPeople() async {
        guard canEdit, committed, let token = try? await auth.getAccessTokenSilently() else { return }
        people = try? await InstructionService.getInstructionSharedUsers(token: token, instructionId: instructionId)
    }

    private func delete() async {
        do {
            let token = try await auth.getAccessTokenSilently()
            try await InstructionService.deleteInstruction(token: token, instructionId: instructionId)
            auth.removeInstruction(instructionId)
            router.navigate(.instructions)
        } catch {
            toasts.showToast(L("instructionsPage.sheet.deleteFailed"))
        }
    }
}

/// The phone's rows under the sheet (InstructionDockRows): Details, then Usage and Versions once
/// the instruction is committed.
struct InstructionDockRows: View {
    @EnvironmentObject var router: AppRouter
    let instruction: InstructionResponse
    let sharing: String
    let usage: InstructionUsageResponse?
    /// The draft's changes since the published version; nil without a draft.
    let draftChanges: Int?
    var onManageSharing: (() -> Void)?

    var body: some View {
        DetailRowsView(rows: rows)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("instruction-dock-rows")
    }

    private var rows: [DetailRowItem] {
        let committed = instruction.version > 0
        var rows = [DetailRowItem(
            id: "details",
            icon: "document-text",
            accent: true,
            title: L("instructionsPage.dock.details"),
            summary: committed
                ? L("instructionsPage.dock.phoneDetails", ["version": instruction.version, "sharing": sharing])
                : L("instructionsPage.dock.phoneDetailsNew", ["sharing": sharing]),
            action: onManageSharing
        )]
        guard committed else { return rows }
        let id = instruction.id
        rows.append(DetailRowItem(
            id: "usage",
            icon: "chat-bubble",
            title: L("instructionsPage.dock.usage"),
            summary: InstructionLabels.usageSummary(usage),
            action: { router.navigate(.instructionUsage(id)) }
        ))
        rows.append(DetailRowItem(
            id: "versions",
            icon: "history",
            title: L("instructionsPage.dock.versions"),
            summary: draftChanges.map { L("instructionsPage.dock.changesSince", ["count": $0, "version": instruction.version]) }
                ?? InstructionLabels.versionLabel(instruction.version, at: instruction.createdAt),
            action: { router.navigate(.instructionHistory(id)) }
        ))
        return rows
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

    @StateObject private var draft: VersionedDraft<InstructionSnapshot>
    @State private var focused = false

    init(instructionId: String, version: Int?) {
        self.instructionId = instructionId
        self.version = version
        _draft = StateObject(wrappedValue: VersionedDraft(type: "instructions", id: instructionId))
    }

    private var latest: InstructionResponse? { auth.versions(of: instructionId).first }

    private static func snapshot(_ instruction: InstructionResponse) -> InstructionSnapshot {
        InstructionSnapshot(name: instruction.name, blocks: instruction.content)
    }

    /// The text this editor can change: an instruction that is one text block.
    private static func plainText(_ snapshot: InstructionSnapshot?) -> String? {
        guard let snapshot else { return nil }
        if snapshot.blocks.isEmpty { return "" }
        guard snapshot.blocks.count == 1, case .text(let text) = snapshot.blocks[0] else { return nil }
        return text
    }

    var body: some View {
        DetailScaffold(
            title: L("instructionDetail.page.editTitle"),
            subtitle: latest?.name,
            backLabel: L("instructionDetail.page.back"),
            onLeading: back,
            actions: draft.snapshot.map { snapshot in AnyView(
                VersionDraftActions(
                    draft: draft,
                    testId: "instruction-draft",
                    invalid: InstructionRenderer.render(snapshot.blocks).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                    onBack: back,
                    onCommitted: committed
                )
            ) }
        ) {
            if latest != nil, draft.snapshot != nil {
                // The fields read the draft as it is now: a value from the last render would undo keystrokes typed since.
                VersionDraftFields(draft: draft, testId: "instruction-draft") {
                    InputTextWithHint(
                        hint: L("instructionDetail.instructionDetailPage.nameHint"),
                        placeholder: L("instructionDetail.instructionDetailPage.namePlaceholder"),
                        text: Binding(
                            get: { draft.snapshot?.name ?? "" },
                            set: { name in
                                guard let current = draft.snapshot else { return }
                                draft.update(InstructionSnapshot(name: name, blocks: current.blocks))
                            }
                        )
                    )
                    InstructionTextEditor(
                        text: Binding(
                            get: { Self.plainText(draft.snapshot) ?? InstructionRenderer.render(draft.snapshot?.blocks ?? [], parts: latest?.parts ?? []) },
                            set: { text in
                                guard let current = draft.snapshot, Self.plainText(current) != nil else { return }
                                draft.update(InstructionSnapshot(name: current.name, instruction: text))
                            }
                        ),
                        focused: $focused
                    )
                    .disabled(Self.plainText(draft.snapshot) == nil)
                    .accessibilityIdentifier("instruction-draft-text")
                }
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
            guard let latest, draft.snapshot == nil else { return }
            let auth = auth
            draft.onStale = { Task { await auth.refreshInstructions() } }
            await draft.load(published: Self.snapshot(latest), version: latest.version, restoreFrom: version) {
                try await auth.getAccessTokenSilently()
            }
        }
        .onChange(of: latest) { _, latest in
            if let latest { draft.setPublished(Self.snapshot(latest), version: latest.version) }
        }
        .onDisappear { draft.leave() }
    }

    private func committed(_ version: Int) {
        toasts.showToast(L("versionDraft.committed", ["version": version]))
        Task {
            await auth.refreshInstructions()
            router.navigate(.instructionDetail(instructionId))
        }
    }

    private func back() {
        draft.leave()
        router.navigate(.instructionDetail(instructionId))
    }
}

// MARK: - Versions (VersionHistory on the instruction's page)

/// An instruction's versions on their own page: compare any two, restore one into your draft.
struct InstructionHistoryView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    let instructionId: String

    var body: some View {
        let latest = auth.customerInstructions.first { $0.id == instructionId }
        DetailScaffold(
            title: L("instructionsPage.dock.versions"),
            subtitle: latest?.name,
            backLabel: L("instructionsPage.title"),
            onLeading: { router.navigate(.instructionDetail(instructionId)) }
        ) {
            if let latest {
                VersionHistoryView(
                    type: "instructions",
                    entityId: instructionId,
                    editable: latest.role != "VIEW",
                    onRestored: { _ in router.navigate(.instructionEdit(instructionId)) },
                    onOpenDraft: { router.navigate(.instructionEdit(instructionId)) },
                    onView: { router.navigate(.instructionDetail(instructionId, version: $0)) },
                    reasonContext: VersionLabels.ReasonContext(
                        partName: { partId in latest.part(partId)?.name },
                        selfId: auth.customerId
                    )
                )
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 64)
            }
        }
        .task(id: auth.customerId) { await auth.refreshInstructions() }
    }
}

// MARK: - Used in (the Usage card's See all usage)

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
            title: L("instructionsPage.dock.usedIn"),
            subtitle: usage.map { InstructionLabels.usageSummary($0) },
            backLabel: L("instructionsPage.title"),
            onLeading: { router.navigate(.instructionDetail(instructionId)) }
        ) {
            DetailIntro(text: L("instructionsPage.usage.intro"))
            if let usage {
                if usage.conversations.isEmpty {
                    Text(L("instructionsPage.usage.never")).webText(14).foregroundStyle(AppTheme.textMuted).frame(maxWidth: .infinity).padding(.top, 40)
                } else {
                    ConversationListView(
                        items: usage.conversations.map { item in
                            ConversationItem(
                                id: item.conversationId,
                                title: item.title,
                                meta: item.firstUsedAt.map { L("instructionsPage.usage.firstUsed", ["date": MemoryLabels.dateOnly($0)]) }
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
                if omitted > 0 { DetailIntro(text: L("instructionsPage.usage.showingNewest", ["count": usage.conversations.count])) }
                if deleted > 0 { DetailIntro(text: L("instructionsPage.usage.deletedMore", ["count": deleted])) }
            } else {
                Text(L(failed ? "instructionsPage.dock.usageFailed" : "instructionsPage.loading"))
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
