import SwiftUI

// MARK: - Shared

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
    /// The part no longer exists: only Remove is left.
    var deleted: Bool
    var ownership: PartOwnership
    var latestVersion: Int?
    var text: String

    init(partId: String, ref: InstructionPartRef?) {
        name = ref?.name ?? ""
        deleted = ref?.deleted == true
        unavailable = ref?.unavailable == true || deleted
        ownership = PartOwnership.of(role: ref?.role, visibility: ref?.visibility)
        if ref == nil {
            owner = ""
        } else {
            owner = unavailable ? PartLabels.unavailableOwner(creatorName: ref?.creatorName, deleted: deleted) : PartLabels.owner(ownership, creatorName: ref?.creatorName)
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

/// One instruction on a phone, as the web's phone layout: the sheet full width, written in place
/// by whoever may edit it (every edit saves the draft a moment later; Commit makes it the next
/// version), then the rows Details, Usage and Versions. `instructionId` nil is a new one, made on
/// its first save; `version` shows a past version, read-only; `restoreFrom` puts one into the draft.
struct InstructionDetailView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var toasts: ToastCenter
    @EnvironmentObject var ai: AIStore
    @EnvironmentObject var conversation: ConversationStore
    let instructionId: String?
    var version: Int?
    var restoreFrom: Int?
    /// Set where the page opens over another screen (the agent editor): its left button closes it.
    var onBack: (() -> Void)?

    @StateObject private var model: InstructionEditorModel
    @State private var opened = false
    @State private var usage: InstructionUsageResponse?
    @State private var people: Result<[SearchUserResponse], Error>?
    /// How often they were asked for: only the last answer counts.
    @State private var peopleReads = 0
    @State private var past: InstructionResponse?
    @State private var pastFailed = false
    @State private var showShare = false
    @State private var confirmDelete = false
    @State private var templates: [InstructionResponse]?
    @State private var templatesFailed = false
    @StateObject private var moderation = SharedItemModeration()

    init(instructionId: String?, version: Int? = nil, restoreFrom: Int? = nil, onBack: (() -> Void)? = nil) {
        self.instructionId = instructionId
        self.version = version
        self.restoreFrom = restoreFrom
        self.onBack = onBack
        _model = StateObject(wrappedValue: InstructionEditorModel(draft: VersionedDraft(type: "instructions", id: instructionId ?? "")))
    }

    private static let empty = InstructionSnapshot(name: "", blocks: [])

    private var currentId: String? { model.instructionId ?? instructionId }
    private var isNew: Bool { instructionId == nil }
    private var latest: InstructionResponse? { currentId.flatMap { id in auth.customerInstructions.first { $0.id == id } } }
    private var role: String { isNew ? "OWNER" : latest?.role ?? "VIEW" }
    private var canEdit: Bool { role != "VIEW" }
    private var publishedVersion: Int { latest?.version ?? 0 }
    private var committed: Bool { publishedVersion > 0 }
    private var canShare: Bool { canEdit && auth.canShare && committed }
    private var older: Int? { version.flatMap { $0 != latest?.version ? $0 : nil } }
    private var sharedItem: SharedItem? { latest != nil && role != "OWNER" ? currentId.map(SharedItem.instruction) : nil }
    /// One that isn't committed yet can't be shared.
    private var sharing: String { InstructionLabels.sharingSummary(role: role, shares: committed ? people : .success([])) }

    private static func published(_ instruction: InstructionResponse?) -> InstructionSnapshot {
        guard let instruction, instruction.version > 0 else { return empty }
        return InstructionSnapshot(name: instruction.name, blocks: instruction.content)
    }

    private var createdBy: String {
        role == "OWNER" ? (auth.customerName.flatMap { $0.isEmpty ? nil : $0 } ?? L("instructionsPage.dock.you")) : moderation.owner?.label ?? ""
    }

    private var displayName: String {
        let name = (canEdit && opened ? model.name : latest?.name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty { return name }
        return latest == nil && isNew ? L("instructionsPage.newInstruction") : L("instructionsPage.untitled")
    }

    var body: some View {
        DetailScaffold(
            title: displayName,
            menuItems: menuItems,
            backLabel: onBack == nil ? nil : L("versionDraft.back"),
            onLeading: onBack ?? router.openPageMenu,
            actions: pinnedActions,
            headerFade: true
        ) {
            if let older, let latest {
                pastVersion(older, latest: latest)
            } else if canEdit && opened {
                editor
            } else if let latest, !canEdit || latest.version > 0 {
                // Read-only, and what an editor sees until their draft opens.
                if !canEdit { DetailBanner(text: L("instructionsPage.sheet.readOnly")) }
                InstructionSheetContent(
                    snapshot: InstructionSnapshot(name: latest.name, blocks: latest.content),
                    parts: latest.parts ?? [],
                    meta: meta,
                    onOpenPart: openPart,
                    testId: "instruction-sheet"
                )
                InstructionDockRows(instruction: latest, sharing: sharing, usage: usage, draftChanges: nil, onManageSharing: nil)
            } else if !isNew && latest == nil && auth.isInstructionsLoaded {
                InstructionStateView(text: L("instructionsPage.notFound")) { router.navigate(.instructions) }
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 64)
            }
        }
        .task(id: auth.customerId) {
            await auth.refreshInstructions()
            await load()
        }
        .task(id: "\(auth.customerId ?? "")#\(canEdit && committed)") { await loadPeople() }
        .task(id: "\(latest != nil || isNew)#\(auth.isAuthenticated)") { await open() }
        .task(id: older) { await loadPast() }
        .onAppear { if let currentId { InstructionsPageView.remember(currentId, customerId: auth.customerId) } }
        .onChange(of: latest) { _, latest in
            guard let latest else { return }
            model.draft.setPublished(Self.published(latest), version: latest.version)
            model.learn(latest.parts ?? [])
        }
        .onChange(of: model.draft.snapshot) { _, snapshot in model.sync(snapshot) }
        .onChange(of: model.draft.commitRefusal) { _, refusal in model.answer(refusal) }
        .onDisappear { model.draft.leave() }
        .sheet(isPresented: Binding(get: { model.picker != nil }, set: { if !$0 { model.picker = nil } })) {
            PartPickerSheet(
                onPick: { part, library in model.pick(part, library: library) },
                onNew: { model.newPart(named: $0) },
                onBrowse: {
                    model.picker = nil
                    model.draft.save()
                    router.addingPartTo = partTarget
                    router.navigate(.parts(.library))
                },
                onClose: { model.picker = nil }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("part-picker")
        }
        .sheet(isPresented: Binding(get: { model.starter != nil }, set: { if !$0 { model.starter = nil } })) {
            InstructionChoiceSheet(
                title: L(model.starter == .template ? "instructionsPage.sheet.templates" : "instructionsPage.sheet.yourInstructions"),
                instructions: model.starter == .template
                    ? templates ?? []
                    : auth.customerInstructions.filter { $0.role == "OWNER" && $0.id != currentId },
                emptyText: L(model.starter == .template ? "instructionsPage.sheet.noTemplates" : "instructionsPage.sheet.noInstructionsToCopy"),
                searchPlaceholder: L(model.starter == .template ? "instructionsPage.sheet.searchTemplates" : "instructionsPage.sheet.searchInstructions"),
                loading: model.starter == .template && templates == nil && !templatesFailed,
                failedText: model.starter == .template && templatesFailed ? L("instructionsPage.sheet.templatesFailed") : nil,
                onPick: { model.start(from: $0) },
                onClose: { model.starter = nil }
            )
            .presentationDetents([.medium, .large])
            .task { if model.starter == .template { await loadTemplates() } }
        }
        .webModal(isPresented: $showShare, title: L("common.shareModal.title")) {
            if let currentId {
                ShareModal(target: .instruction(currentId), isOwner: role == "OWNER", onPeopleChange: { Task { await loadPeople() } }, onClose: { showShare = false })
            }
        }
        .webConfirm(L("instructionsPage.sheet.deleteConfirm"), isPresented: $confirmDelete) {
            Task { await delete() }
        }
        .task(id: sharedItem) { await moderation.load(item: sharedItem, auth: auth) }
        .sharedItemModerationDialogs(moderation) { router.navigate(.instructions) }
    }

    // MARK: Editing

    private var editor: some View {
        Group {
            VersionDraftFields(
                draft: model.draft,
                testId: "instruction-draft",
                hint: committed ? nil : L("instructionsPage.sheet.commitHintFirst", ["version": 1]),
                onDiscarded: discarded
            ) {
                InstructionSheetEditor(model: model, meta: meta, onOpenPart: openPart, testId: "instruction-sheet")
            }
            if let latest {
                InstructionDockRows(
                    instruction: latest,
                    sharing: sharing,
                    usage: usage,
                    draftChanges: model.draft.changed && committed ? InstructionText.countChanges(published: Self.published(latest), draft: model.snapshot) : nil,
                    onManageSharing: canShare ? { showShare = true } : nil
                )
            }
        }
    }

    private var meta: String {
        guard let latest, latest.version > 0 else { return L("instructionsPage.sheet.metaNew") }
        return L("instructionsPage.sheet.metaCommitted", [
            "version": latest.version, "date": InstructionLabels.committedWhen(latest.createdAt), "name": createdBy,
        ])
    }

    /// Use in a new chat (once committed) beside Commit; Back where the page opens over another.
    private var pinnedActions: AnyView? {
        if canEdit && opened {
            let snapshot = model.snapshot
            let invalid = InstructionText.isBlank(snapshot) || InstructionText.emptyNewParts(snapshot.blocks) > 0
            let leading: (() -> Void)? = onBack ?? (committed ? { latest.map(useInNewChat) } : nil)
            return AnyView(
                VersionDraftActions(
                    draft: model.draft,
                    testId: "instruction-draft",
                    invalid: invalid,
                    backLabel: onBack == nil ? L("instructionsPage.sheet.useInNewChat") : L("versionDraft.back"),
                    backIcon: onBack == nil ? "chat-bubble" : nil,
                    onBack: leading,
                    onCommitted: committed(_:)
                )
            )
        }
        guard let latest, latest.version > 0, older == nil else { return nil }
        return AnyView(
            PillButton(label: L("instructionsPage.sheet.useInNewChat"), icon: "chat-bubble", style: .secondary, fullWidth: true) {
                useInNewChat(latest)
            }
            .accessibilityIdentifier("instruction-use-in-chat")
        )
    }

    private var menuItems: [MobileHeaderMenuItem] {
        guard let currentId, latest != nil else { return [] }
        var items: [MobileHeaderMenuItem] = []
        if committed { items.append(MobileHeaderMenuItem(label: L("versionHistory.title")) { router.navigate(.instructionHistory(currentId)) }) }
        if role == "OWNER", committed { items.append(MobileHeaderMenuItem(label: L("instructionsPage.sheet.deleteInstruction"), destructive: true) { confirmDelete = true }) }
        return items + moderation.menuItems
    }

    private func open() async {
        guard !opened else { return }
        let auth = auth
        let router = router
        model.getToken = auth.tokenSource()
        model.toast = { [toasts] in toasts.showToast($0) }
        let session = auth.session
        model.onPartCreated = { if session == auth.session { auth.updatePart($0) } }
        model.listedParts = { Set(auth.myParts.map(\.id)) }
        model.draft.onLeftEmpty = { if session == auth.session { auth.removeInstruction($0) } }
        model.draft.isKept = router.isAwaited(instruction:)
        if isNew {
            guard auth.isAuthenticated else { return }
            var listedBefore: Set<String> = []
            model.draft.create = { snapshot in
                listedBefore = Set(auth.customerInstructions.map(\.id))
                return try await auth.askOrThrow {
                    try await InstructionService.createInstructionDraft(token: $0, request: CreateInstructionDraftRequest(name: snapshot.name, blocks: snapshot.blocks))
                }.id
            }
            model.draft.findCreated = { sent in
                let listed = try await auth.askOrThrow { try await InstructionService.getCustomerInstructions(token: $0) }.instructions
                return InstructionService.created(sent, in: listed, before: listedBefore)?.id
            }
            model.draft.onCreated = { [model] id in
                guard session == auth.session else { return }
                let snapshot = model.snapshot
                auth.updateInstruction(InstructionResponse(
                    id: id, version: 0, name: snapshot.name, instruction: "", role: "OWNER", blocks: snapshot.blocks,
                    draft: DraftInfo(baseVersion: 0, updatedAt: ISO8601DateFormatter().string(from: Date())), usageCount: 0
                ))
                InstructionsPageView.remember(id, customerId: auth.customerId)
                if router.addingPartTo == .newInstruction { router.addingPartTo = .instruction(id) }
            }
            model.draft.start(published: Self.empty, getToken: auth.tokenSource())
            model.sync(model.draft.snapshot)
            opened = true
            takePartToAdd()
            return
        }
        guard let latest, latest.role != "VIEW", auth.isAuthenticated else { return }
        model.learn(latest.parts ?? [])
        model.draft.onStale = { Task { await auth.refreshInstructions(force: true) } }
        await model.draft.load(published: Self.published(latest), version: latest.version, restoreFrom: restoreFrom, getToken: auth.tokenSource())
        model.sync(model.draft.snapshot)
        opened = true
        takePartToAdd()
    }

    private func loadTemplates() async {
        guard templates == nil, let token = try? await auth.getAccessTokenSilently() else { return }
        do {
            templates = try await InstructionService.templates(token: token)
        } catch {
            templatesFailed = true
        }
    }

    private func committed(_ version: Int) {
        toasts.showToast(L("versionDraft.committed", ["version": version]))
        guard let id = model.instructionId else { return }
        let first = !committed
        Task {
            guard let answer = await auth.ask({ try await InstructionService.getInstructionVersion(token: $0, instructionId: id, version: version) }) else { return }
            if case .success(var fresh) = answer {
                fresh.draft = nil
                auth.updateInstruction(fresh)
            } else {
                await auth.refreshInstructions(force: true)
            }
            await load()
            if first { router.replace(.instructionDetail(id)) }
        }
    }

    private func discarded() {
        guard !committed, let id = model.instructionId else { return }
        auth.removeInstruction(id)
        router.navigate(.instructions)
    }

    /// The part's page, where its text changes.
    private var openPart: ((String) -> Void)? {
        { partId in
            model.draft.save()
            router.navigate(.partDetail(partId))
        }
    }

    private var partTarget: AppRouter.PartTarget? {
        if let currentId { return .instruction(currentId) }
        return isNew ? .newInstruction : nil
    }

    /// A part picked in the Library or on a part's page for this instruction goes in now.
    private func takePartToAdd() {
        guard let add = router.partToAdd, add.target == partTarget else { return }
        router.partToAdd = nil
        model.add(add.part, library: add.library)
    }

    // MARK: A past version

    @ViewBuilder
    private func pastVersion(_ older: Int, latest: InstructionResponse) -> some View {
        DetailBanner(
            text: L("instructionsPage.sheet.olderBanner", ["version": older, "latest": latest.version]),
            linkLabel: canEdit ? L("instructionsPage.sheet.restore", ["version": older]) : L("instructionsPage.sheet.backToLatest"),
            onLink: {
                if canEdit, let currentId { router.navigate(.instructionEdit(currentId, version: older)) } else { router.navigate(.instructionDetail(latest.id)) }
            }
        )
        if let past {
            InstructionSheetContent(
                snapshot: InstructionSnapshot(name: past.name, blocks: past.content),
                parts: past.parts ?? [],
                meta: L("instructionsPage.sheet.metaVersion", ["version": past.version, "date": MemoryLabels.dateOnly(past.createdAt)]),
                record: true,
                onOpenPart: openPart,
                testId: "instruction-sheet"
            )
        } else {
            Text(L(pastFailed ? "instructionsPage.sheet.versionFailed" : "instructionsPage.sheet.loadingVersion", ["version": older]))
                .webText(14).foregroundStyle(AppTheme.textMuted).frame(maxWidth: .infinity).padding(.top, 40)
        }
    }

    // MARK: Loading and actions

    private func useInNewChat(_ instruction: InstructionResponse) {
        model.draft.save()
        ai.selectedInstructionId = instruction.id
        ai.systemPrompt = instruction.instruction
        conversation.resetConversation()
        router.navigate(.chat)
    }

    private func load() async {
        guard committed, let currentId, let token = try? await auth.getAccessTokenSilently() else { return }
        usage = try? await InstructionService.usage(token: token, instructionId: currentId)
    }

    private func loadPast() async {
        past = nil
        pastFailed = false
        guard let older, let currentId, let token = try? await auth.getAccessTokenSilently() else { return }
        do {
            past = try await InstructionService.getInstructionVersion(token: token, instructionId: currentId, version: older)
        } catch {
            pastFailed = true
        }
    }

    private func loadPeople() async {
        guard canEdit, committed, let currentId else { return }
        peopleReads += 1
        let read = peopleReads
        let answer = await auth.ask { try await InstructionService.getInstructionSharedUsers(token: $0, instructionId: currentId) }
        guard let answer, read == peopleReads, !Task.isCancelled else { return }
        people = answer
    }

    private func delete() async {
        guard let currentId else { return }
        do {
            guard try await auth.ask({ try await InstructionService.deleteInstruction(token: $0, instructionId: currentId) })?.get() != nil else { return }
            auth.removeInstruction(currentId)
            router.navigate(.instructions)
        } catch {
            toasts.showToast(error.changeFailure(L("instructionsPage.sheet.deleteFailed")))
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
