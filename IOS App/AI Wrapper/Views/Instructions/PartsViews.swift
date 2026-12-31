import SwiftUI

// MARK: - Labels

enum PartPageLabels {
    /// Who can use a part: only you, you and others, or anyone (the Library). `isKnown`: the part is as the server had it
    /// when it was last asked.
    static func sharing(_ part: PartResponse, shares: [SearchUserResponse]?, isKnown: Bool = true) -> String {
        if !isKnown, part.role == "OWNER" { return L("common.shareModal.loadFailed") }
        if part.visibility == .public || shares?.contains(where: { $0.customerId == PublicShare.customerId }) == true {
            return L("instructionsPage.part.inLibrary")
        }
        if part.role != "OWNER" { return L("instructionsPage.part.sharedWithYou") }
        let people = (shares ?? []).filter { $0.customerId != PublicShare.customerId }
        // The part is there before the list of its people.
        if people.isEmpty { return L(part.visibility == .shared ? "instructionsPage.part.shared" : "instructionsPage.part.onlyYou") }
        return L("instructionsPage.part.sharedWith", ["count": people.count])
    }

    /// "3 instructions", or that none uses it yet.
    static func usedIn(_ followers: PartFollowersResponse?) -> String {
        guard let followers else { return L("instructionsPage.loading") }
        let count = followers.followers.count + followers.hidden
        return count == 0 ? L("instructionsPage.part.notUsed") : L("instructionsPage.part.usedInCount", ["count": count])
    }

    /// "follows the latest", "pinned to v2".
    static func mode(_ follower: PartFollower) -> String {
        guard follower.pinned else { return L("instructionsPage.part.followsLatest") }
        return L("instructionsPage.part.pinnedTo", ["version": follower.pinnedVersion ?? 0])
    }

    /// What deleting it does to the instructions that place it.
    static func deleteConfirm(_ name: String, _ followers: PartFollowersResponse?) -> String {
        let title = L("instructionsPage.part.deleteTitle", ["name": name])
        let names = (followers?.followers ?? []).map(\.name)
        guard !names.isEmpty else { return title + " " + L("instructionsPage.part.deleteConfirm") }
        return title + " " + L("instructionsPage.part.deleteFreeze", ["count": names.count, "names": names.joined(separator: ", ")])
    }

    /// "Couldn't update 2 instructions: VC, Trader".
    static func couldntUpdate(_ failed: [PartFollowerFailure]) -> String {
        L("instructionsPage.part.couldntUpdate", ["count": failed.count, "names": failed.map(\.name).joined(separator: ", ")])
    }
}

// MARK: - Lists (the Parts card's Mine, Shared with me, Library)

/// One of the Parts card's lists: the parts you made (with New part), the ones shared with you by
/// name, or the Library's public parts with its search, each opening the part's page.
struct PartsListView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    let scope: PartScope

    @State private var library: [PartResponse]?
    @State private var failed = false
    @State private var query = ""
    @State private var found: [PartResponse]?
    @State private var searchFailed = false
    @State private var notice: String?
    @State private var searchTask: Task<Void, Never>?

    private var key: String { scope == .all ? "mine" : scope.rawValue }

    private var title: String { L("instructionsPage.lists.\(key)Title") }

    private var trimmed: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var parts: [PartResponse]? {
        switch scope {
        case .mine, .all: return auth.isPartsLoaded || !auth.myParts.isEmpty ? auth.myParts : nil
        case .shared: return auth.isPartsLoaded || !auth.sharedParts.isEmpty ? auth.sharedParts : nil
        case .library:
            guard !trimmed.isEmpty else { return library }
            if let found { return found }
            let needle = trimmed.lowercased()
            return library?.filter { $0.name.lowercased().contains(needle) || $0.text.lowercased().contains(needle) }
        }
    }

    var body: some View {
        DetailScaffold(
            title: title,
            menuItems: scope == .mine ? [MobileHeaderMenuItem(label: L("instructionsPage.part.newPart")) { router.navigate(.partDetail(nil)) }] : [],
            onLeading: router.openPageMenu
        ) {
            DetailIntro(text: L("instructionsPage.lists.\(key)Intro"))
            if scope == .mine {
                PillButton(label: L("instructionsPage.part.newPart"), icon: "add-icon", style: .secondary, size: .sm, minWidth: nil) {
                    router.navigate(.partDetail(nil))
                }
                .fixedSize()
                .accessibilityIdentifier("parts-new")
            }
            if scope == .library {
                InputTextWithHint(placeholder: L("instructionsPage.lists.searchLibrary"), text: $query)
                    .accessibilityIdentifier("parts-library-search")
                SearchNotice(code: notice)
                if let target = router.addingPartTo {
                    DetailBanner(text: L("instructionsPage.partsList.addingTo", ["name": instructionName(target)]))
                }
            }
            if searchFailed {
                Text(L("layout.mobileMenu.searchFailed"))
                    .webText(14).foregroundStyle(AppTheme.textMuted).frame(maxWidth: .infinity).padding(.top, 32)
                    .accessibilityIdentifier("parts-search-failed")
            } else if let parts {
                if parts.isEmpty {
                    Text(L(trimmed.isEmpty ? "instructionsPage.lists.empty.\(key)" : "instructionsPage.lists.empty.noMatches"))
                        .webText(14, lineHeight: 20).foregroundStyle(AppTheme.textMuted)
                        .frame(maxWidth: .infinity).padding(.top, 32)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("parts-list-empty")
                } else {
                    PartRowsView(parts: parts) { router.navigate(.partDetail($0.id)) }
                }
            } else {
                Text(L(failed ? "instructionsPage.lists.loadFailed" : "instructionsPage.loading"))
                    .webText(14).foregroundStyle(AppTheme.textMuted).frame(maxWidth: .infinity).padding(.top, 32)
            }
        }
        .task(id: scope) { await load() }
        .onChange(of: trimmed) { _, value in search(value) }
    }

    private func instructionName(_ target: AppRouter.PartTarget) -> String {
        guard case .instruction(let id) = target, let name = auth.customerInstructions.first(where: { $0.id == id })?.name, !name.isEmpty else {
            return L("instructionsPage.newInstruction")
        }
        return name
    }

    private func load() async {
        if scope != .library {
            await auth.refreshParts()
            return
        }
        guard let token = try? await auth.getAccessTokenSilently() else { return }
        do {
            library = try await PartService.list(token: token, scope: .library).parts
        } catch {
            failed = true
        }
    }

    /// The Library's search on the server; until it answers, the list is filtered here.
    private func search(_ value: String) {
        searchTask?.cancel()
        found = nil
        searchFailed = false
        notice = nil
        guard !value.isEmpty else { return }
        searchTask = Task {
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled else { return }
            do {
                let token = try await auth.getAccessTokenSilently()
                let results = try await PartService.search(token: token, query: value, scope: .library, limit: PartService.pageSize)
                guard !Task.isCancelled else { return }
                found = results.parts
                notice = results.notice
            } catch {
                if !Task.isCancelled { searchFailed = true }
            }
        }
    }
}

/// Parts in a bordered list: name, whose it is and its version, the start of its text.
struct PartRowsView: View {
    let parts: [PartResponse]
    var onOpen: ((PartResponse) -> Void)?

    /// How much of a part's text a row shows.
    static let previewChars = 120

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(parts.enumerated()), id: \.element.id) { index, part in
                Button { onOpen?(part) } label: { row(part) }
                    .buttonStyle(RowPressStyle())
                    .disabled(onOpen == nil)
                    .accessibilityIdentifier("part-row-\(part.id)")
                if index < parts.count - 1 {
                    Rectangle().fill(AppTheme.border).frame(height: 1)
                }
            }
        }
        .background(AppTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(AppTheme.border, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("parts-list")
    }

    /// "yours · v3", "by maria · in the Library · v4".
    static func meta(_ part: PartResponse) -> String {
        let owner = part.role == "OWNER"
            ? L("instructionsPage.lists.yours")
            : L("instructionsPage.lists.by", ["name": part.creatorName ?? ""]) + " · " + L("instructionsPage.lists.visibility.\(part.visibility.rawValue)")
        let version = part.version > 0 ? L("instructionsPage.row.version", ["version": part.version]) : L("instructionsPage.row.draft")
        return owner + " · " + version
    }

    private func row(_ part: PartResponse) -> some View {
        HStack(spacing: 14) {
            WebIcon(name: "link", size: 18, color: AppTheme.primary)
                .frame(width: 36, height: 36)
                .background(AppTheme.primarySubtle)
                .clipShape(RoundedRectangle(cornerRadius: 10))
            VStack(alignment: .leading, spacing: 3) {
                let name = part.name.trimmingCharacters(in: .whitespacesAndNewlines)
                WebTruncatedLine(name.isEmpty ? L("instructionsPage.untitled") : name).webText(15.5, 600)
                    .foregroundStyle(name.isEmpty ? AppTheme.textMuted : AppTheme.textPrimary)
                WebTruncatedLine(Self.meta(part)).webText(13).foregroundStyle(AppTheme.textMuted)
                if !part.text.isEmpty {
                    Text(String(part.text.prefix(Self.previewChars)).split(whereSeparator: \.isNewline).joined(separator: " "))
                        .webText(13, lineHeight: 18)
                        .foregroundStyle(AppTheme.textMuted)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if onOpen != nil {
                WebIcon(name: "alt-arrow-right", size: 16, color: AppTheme.textMuted)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(minHeight: 64)
        .contentShape(Rectangle())
    }
}

// MARK: - A part's page

/// A part's page: its name and text, written in place by whoever may edit it through the same
/// draft frame as an instruction, then Details (who can use it, Manage sharing, Publish to the
/// Library), Used in and Versions. `partId` nil is a new part, made on its first save.
struct PartDetailView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var toasts: ToastCenter
    let partId: String?

    @StateObject private var draft: VersionedDraft<PartSnapshot>
    @State private var part: PartResponse?
    @State private var loadFailed = false
    @State private var followers: PartFollowersResponse?
    @State private var shares: [SearchUserResponse]?
    @State private var isSharingKnown = true
    /// How often the part was asked for: the page shows only the last answer.
    @State private var reads = 0
    @State private var opened = false
    @State private var showShare = false
    @State private var confirmDelete = false
    @State private var choosingInstruction = false
    @State private var publishing = false
    @StateObject private var moderation = SharedItemModeration()

    init(partId: String?) {
        self.partId = partId
        _draft = StateObject(wrappedValue: VersionedDraft(type: "parts", id: partId ?? ""))
    }

    private static let empty = PartSnapshot(name: "", text: "")

    private var currentId: String? { draft.id.isEmpty ? partId : draft.id }
    private var isNew: Bool { partId == nil }
    private var role: String { isNew ? "OWNER" : part?.role ?? "VIEW" }
    private var canEdit: Bool { role != "VIEW" }
    private var committed: Bool { (part?.version ?? 0) > 0 }
    private var isOwner: Bool { role == "OWNER" }
    private var inLibrary: Bool { part?.visibility == .public }
    private var sharedItem: SharedItem? { part != nil && role != "OWNER" ? currentId.map(SharedItem.part) : nil }

    private static func published(_ part: PartResponse?) -> PartSnapshot {
        guard let part, part.version > 0 else { return empty }
        return PartSnapshot(name: part.name, text: part.text)
    }

    private var displayName: String {
        let name = ((canEdit && opened ? draft.snapshot?.name : part?.name) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty { return name }
        return isNew && !committed ? L("instructionsPage.part.newPart") : L("instructionsPage.part.untitled")
    }

    private var meta: String {
        guard let part, part.version > 0 else { return L("instructionsPage.sheet.metaNew") }
        let creator = isOwner ? (auth.customerName.flatMap { $0.isEmpty ? nil : $0 } ?? L("instructionsPage.dock.you")) : part.creatorName ?? ""
        return L("instructionsPage.sheet.metaCommitted", ["version": part.version, "date": InstructionLabels.committedWhen(part.updatedAt ?? part.createdAt), "name": creator])
    }

    var body: some View {
        DetailScaffold(
            title: displayName,
            menuItems: menuItems,
            onLeading: router.openPageMenu,
            actions: pinnedActions,
            headerFade: true
        ) {
            if canEdit && opened {
                VersionDraftFields(
                    draft: draft,
                    testId: "part-draft",
                    hint: committed ? nil : L("instructionsPage.sheet.commitHintFirst", ["version": 1]),
                    onDiscarded: discarded
                ) {
                    sheet(editable: true)
                }
                rows
            } else if part != nil {
                if !canEdit { DetailBanner(text: L("instructionsPage.part.readOnly")) }
                sheet(editable: false)
                rows
            } else if loadFailed {
                VStack(spacing: 12) {
                    Text(L("instructionsPage.part.notFound")).webText(16, 600).foregroundStyle(AppTheme.textPrimary).multilineTextAlignment(.center)
                    PillButton(label: L("instructionsPage.parts.mine"), style: .secondary) { router.navigate(.parts(.mine)) }
                }
                .frame(maxWidth: .infinity).padding(.top, 64)
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 64)
            }
        }
        .task(id: auth.isAuthenticated) { await open() }
        .webModal(isPresented: $showShare, title: L("common.shareModal.title")) {
            if let currentId {
                ShareModal(target: .part(currentId), isOwner: isOwner, onPeopleChange: { Task { await reload() } }, onClose: { showShare = false })
            }
        }
        .webConfirm(PartPageLabels.deleteConfirm(part?.name ?? "", followers), isPresented: $confirmDelete) {
            Task { await delete() }
        }
        .sheet(isPresented: $choosingInstruction) {
            InstructionChoiceSheet(
                title: L("instructionsPage.partPage.chooseInstruction"),
                instructions: auth.customerInstructions.filter { $0.role != "VIEW" },
                onPick: { instruction in
                    choosingInstruction = false
                    useIn(.instruction(instruction.id))
                },
                onClose: { choosingInstruction = false }
            )
            .presentationDetents([.medium, .large])
        }
        .task(id: sharedItem) { await moderation.load(item: sharedItem, auth: auth) }
        .sharedItemModerationDialogs(moderation) { router.navigate(.parts(.mine)) }
        .onDisappear { draft.leave() }
    }

    // MARK: The sheet

    private func sheet(editable: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if editable {
                TextField(
                    L("instructionsPage.part.namePlaceholder"),
                    text: Binding(get: { draft.snapshot?.name ?? "" }, set: { name in draft.update(PartSnapshot(name: name, text: draft.snapshot?.text ?? "")) }),
                    axis: .vertical
                )
                .webText(serif: 24, 600, lineHeight: 30)
                .foregroundStyle(AppTheme.textPrimary)
                .tint(AppTheme.primary)
                .accessibilityLabel(L("instructionsPage.part.nameLabel"))
                .accessibilityIdentifier("part-sheet-title")
            } else {
                Text(part?.name ?? "")
                    .webText(serif: 24, 600, lineHeight: 30)
                    .foregroundStyle(AppTheme.textPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("part-sheet-title")
            }
            Text(meta).webText(13).foregroundStyle(AppTheme.textMuted).padding(.bottom, 8)
                .accessibilityIdentifier("part-sheet-meta")
            SheetTextView(
                text: Binding(
                    get: { editable ? draft.snapshot?.text ?? "" : part?.text ?? "" },
                    set: { text in draft.update(PartSnapshot(name: draft.snapshot?.name ?? "", text: text)) }
                ),
                editable: editable,
                placeholder: editable ? L("instructionsPage.part.placeholder") : nil,
                accessibilityLabel: L("instructionsPage.part.editorLabel"),
                testId: "part-sheet-text"
            )
            let words = InstructionText.countWords(editable ? draft.snapshot?.text ?? "" : part?.text ?? "")
            if words > 0 {
                Text(L("instructionsPage.sheet.words", ["count": words])).webText(13).foregroundStyle(AppTheme.textMuted).padding(.top, 8)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("part-sheet")
    }

    // MARK: Rows

    @ViewBuilder
    private var rows: some View {
        if let part, committed, let currentId {
            VStack(alignment: .leading, spacing: 12) {
                DetailRowsView(rows: [
                    DetailRowItem(
                        id: "part-details",
                        icon: "document-text",
                        accent: true,
                        title: L("instructionsPage.dock.details"),
                        summary: L("instructionsPage.dock.phoneDetails", ["version": part.version, "sharing": PartPageLabels.sharing(part, shares: shares, isKnown: isSharingKnown)]),
                        action: canEdit && auth.canShare ? { showShare = true } : nil
                    ),
                    DetailRowItem(
                        id: "part-used-in",
                        icon: "link",
                        title: L("instructionsPage.part.usedIn"),
                        summary: PartPageLabels.usedIn(followers),
                        action: { router.navigate(.partFollowers(currentId)) }
                    ),
                    DetailRowItem(
                        id: "part-versions",
                        icon: "history",
                        title: L("instructionsPage.dock.versions"),
                        summary: InstructionLabels.versionLabel(part.version, at: part.updatedAt ?? part.createdAt),
                        action: { router.navigate(.partHistory(currentId)) }
                    ),
                ])
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("part-rows")
                if let failed = followers?.failed, !failed.isEmpty {
                    DetailIntro(text: PartPageLabels.couldntUpdate(failed))
                        .accessibilityIdentifier("part-failed")
                }
                if isOwner, auth.canShare {
                    PillButton(
                        label: L(inLibrary ? "instructionsPage.part.unpublish" : "instructionsPage.part.publish"),
                        style: .secondary, size: .sm, disabled: publishing, minWidth: nil
                    ) { Task { await setPublished(!inLibrary) } }
                    .fixedSize()
                    .accessibilityIdentifier(inLibrary ? "part-unpublish" : "part-publish")
                }
            }
        }
    }

    private var pinnedActions: AnyView? {
        let target = router.addingPartTo
        let addLabel = target != nil ? L("instructionsPage.lists.addToInstruction") : L("instructionsPage.lists.useInInstruction")
        let add: (() -> Void)? = committed ? {
            if let target { useIn(target) } else { choosingInstruction = true }
        } : nil
        if canEdit && opened {
            return AnyView(
                VersionDraftActions(
                    draft: draft,
                    testId: "part-draft",
                    invalid: (draft.snapshot?.name ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        || (draft.snapshot?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                    backLabel: addLabel,
                    onBack: add,
                    onCommitted: committed(_:)
                )
            )
        }
        guard let add else { return nil }
        return AnyView(
            PillButton(label: addLabel, icon: "add-icon", fullWidth: true, action: add)
                .accessibilityIdentifier("part-use-in-instruction")
        )
    }

    private var menuItems: [MobileHeaderMenuItem] {
        guard let currentId, committed else { return [] }
        var items = [MobileHeaderMenuItem(label: L("versionHistory.title")) { router.navigate(.partHistory(currentId)) }]
        if isOwner {
            items.append(MobileHeaderMenuItem(label: L("instructionsPage.part.deletePart"), destructive: true) { confirmDelete = true })
        }
        return items + moderation.menuItems
    }

    // MARK: Loading and actions

    private func open() async {
        guard auth.isAuthenticated, !opened else { return }
        let auth = auth
        let session = auth.session
        draft.onLeftEmpty = { if session == auth.session { auth.removePart($0) } }
        if isNew {
            var listedBefore: Set<String> = []
            draft.create = { snapshot in
                listedBefore = Set(auth.myParts.map(\.id))
                return try await auth.askOrThrow { try await PartService.createDraft(token: $0, request: CreatePartDraftRequest(name: snapshot.name, text: snapshot.text)) }.id
            }
            draft.findCreated = { sent in
                try await auth.askOrThrow { try await PartService.findCreated(token: $0, sent: sent, before: listedBefore, draft: true) }?.id
            }
            draft.start(published: Self.empty, getToken: auth.tokenSource())
            opened = true
            return
        }
        await reload()
        guard let part, part.role != "VIEW" else { return }
        draft.onStale = { Task { await auth.refreshParts(force: true) } }
        await draft.load(published: Self.published(part), version: part.version, restoreFrom: nil, getToken: auth.tokenSource())
        opened = true
    }

    /// The part as the server has it now; nil when it couldn't be read.
    @discardableResult
    private func reload() async -> PartResponse? {
        guard let currentId else { return nil }
        reads += 1
        let read = reads
        guard let token = try? await auth.getAccessTokenSilently() else {
            if read == reads { isSharingKnown = false }
            return nil
        }
        let fresh: PartResponse
        do {
            fresh = try await PartService.get(token: token, partId: currentId)
        } catch {
            guard read == reads else { return nil }
            if part == nil { loadFailed = true }
            isSharingKnown = false
            return nil
        }
        guard read == reads else { return fresh }
        part = fresh
        draft.setPublished(Self.published(fresh), version: fresh.version)
        loadFailed = false
        isSharingKnown = true
        guard committed else { return fresh }
        let followers = try? await PartService.followers(token: token, partId: currentId)
        guard read == reads else { return fresh }
        self.followers = followers
        guard canEdit else { return fresh }
        let shares = try? await PartService.sharedUsers(token: token, partId: currentId)
        if read == reads { self.shares = shares }
        return fresh
    }

    private func committed(_ version: Int) {
        toasts.showToast(L("versionDraft.committed", ["version": version]))
        let first = !committed
        let session = auth.session
        Task {
            await reload()
            guard session == auth.session else { return }
            if let part { auth.updatePart(part) }
            // The instructions that follow it were re-rendered.
            await auth.refreshInstructions(force: true)
            if first, let currentId { router.replace(.partDetail(currentId)) }
        }
    }

    private func discarded() {
        guard !committed, let currentId else { return }
        auth.removePart(currentId)
        router.navigate(.parts(.mine))
    }

    private func setPublished(_ publish: Bool) async {
        guard let part else { return }
        publishing = true
        defer { publishing = false }
        await PartLibrary.set(part, isIn: publish, auth: auth, toasts: toasts, read: reload)
    }

    private func delete() async {
        guard let currentId else { return }
        do {
            guard try await auth.ask({ try await PartService.delete(token: $0, partId: currentId, freezeOwn: true) })?.get() != nil else { return }
            auth.removePart(currentId)
            await auth.refreshInstructions(force: true)
            toasts.showToast(L("instructionsPage.part.deleted", ["name": part?.name ?? ""]))
            router.navigate(.parts(.mine))
        } catch {
            toasts.showToast((error as? APIError).map(\.message) ?? L("instructionsPage.part.deleteFailed"))
        }
    }

    /// The part goes into the instruction, which opens with it placed: a Library part pinned to the
    /// version adopted, any other following its latest.
    private func useIn(_ target: AppRouter.PartTarget) {
        guard let part else { return }
        draft.save()
        router.partToAdd = AppRouter.PartToAdd(target: target, part: part, library: part.visibility == .public && part.role != "OWNER")
        router.addingPartTo = nil
        switch target {
        case .instruction(let id): router.navigate(.instructionDetail(id))
        case .newInstruction: router.navigate(.instructionEdit(nil))
        }
    }
}

// MARK: - Choosing an instruction

/// Your instructions to pick one from (Use in an instruction, Copy an instruction), with a search.
struct InstructionChoiceSheet: View {
    let title: String
    let instructions: [InstructionResponse]
    var emptyText = L("instructionsPage.sheet.noInstructionsToCopy")
    var searchPlaceholder = L("instructionsPage.sheet.searchInstructions")
    var loading = false
    var failedText: String?
    let onPick: (InstructionResponse) -> Void
    let onClose: () -> Void

    @State private var query = ""

    private var shown: [InstructionResponse] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let listed = instructions.filter { $0.version > 0 }
        guard !needle.isEmpty else { return listed }
        return listed.filter { $0.name.lowercased().contains(needle) || $0.instruction.lowercased().contains(needle) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(title).webText(17, 600).foregroundStyle(AppTheme.textPrimary)
                Spacer()
                Button(action: onClose) {
                    WebIcon(name: "close", size: 20, color: AppTheme.textMuted).frame(width: 44, height: 44)
                }
                .buttonStyle(WebPressStyle())
                .accessibilityLabel(L("instructionsPage.picker.close"))
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            InputTextWithHint(placeholder: searchPlaceholder, text: $query)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if loading {
                        Text(L("instructionsPage.loading")).webText(13.5).foregroundStyle(AppTheme.textMuted).padding(16)
                    } else if let failedText {
                        Text(failedText).webText(13.5).foregroundStyle(AppTheme.textMuted).padding(16)
                    } else if shown.isEmpty {
                        Text(query.isEmpty ? emptyText : L("instructionsPage.picker.noMatches")).webText(13.5).foregroundStyle(AppTheme.textMuted).padding(16)
                    }
                    ForEach(shown) { instruction in
                        Button { onPick(instruction) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                WebTruncatedLine(instruction.name.isEmpty ? L("instructionsPage.untitled") : instruction.name).webText(15, 600)
                                    .foregroundStyle(AppTheme.textPrimary)
                                Text(String(instruction.instruction.prefix(PartRowsView.previewChars)).split(whereSeparator: \.isNewline).joined(separator: " "))
                                    .webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted).lineLimit(2)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 10)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(RowPressStyle())
                        .accessibilityIdentifier("instruction-choice-\(instruction.id)")
                    }
                }
                .padding(.bottom, 24)
            }
        }
        .background(AppTheme.surface)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("instruction-choice")
    }
}

// MARK: - Versions and Used in

/// A part's versions on their own page: compare any two, restore one into your draft.
struct PartHistoryView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    let partId: String

    private var part: PartResponse? { (auth.myParts + auth.sharedParts).first { $0.id == partId } }

    var body: some View {
        DetailScaffold(
            title: L("instructionsPage.dock.versions"),
            subtitle: part?.name,
            backLabel: L("instructionsPage.partPage.title"),
            onLeading: { router.navigate(.partDetail(partId)) }
        ) {
            VersionHistoryView(
                type: "parts",
                entityId: partId,
                editable: part.map { $0.role != "VIEW" } ?? false,
                onRestored: { _ in router.navigate(.partDetail(partId)) },
                onOpenDraft: { router.navigate(.partDetail(partId)) }
            )
        }
    }
}

/// The instructions you can see that place a part, how each places it, how many you can't see,
/// and the ones that couldn't take its latest version.
struct PartFollowersView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    let partId: String

    @State private var followers: PartFollowersResponse?
    @State private var failed = false

    var body: some View {
        DetailScaffold(
            title: L("instructionsPage.part.usedIn"),
            subtitle: followers.map { PartPageLabels.usedIn($0) },
            backLabel: L("instructionsPage.partPage.title"),
            onLeading: { router.navigate(.partDetail(partId)) }
        ) {
            DetailIntro(text: L("instructionsPage.partPage.usedInIntro"))
            if let followers {
                if followers.followers.isEmpty && followers.hidden == 0 {
                    Text(L("instructionsPage.part.notUsed")).webText(14).foregroundStyle(AppTheme.textMuted).frame(maxWidth: .infinity).padding(.top, 32)
                } else if !followers.followers.isEmpty {
                    DetailRowsView(rows: followers.followers.map { follower in
                        DetailRowItem(
                            id: "follower-\(follower.instructionId)",
                            icon: "document-text",
                            title: follower.name.isEmpty ? L("instructionsPage.untitled") : follower.name,
                            summary: PartPageLabels.mode(follower),
                            action: { router.navigate(.instructionDetail(follower.instructionId)) }
                        )
                    })
                }
                if followers.hidden > 0 { DetailIntro(text: L("instructionsPage.part.hidden", ["count": followers.hidden])) }
                if !followers.failed.isEmpty { DetailIntro(text: PartPageLabels.couldntUpdate(followers.failed)) }
            } else {
                Text(L(failed ? "instructionsPage.sheet.partsFailed" : "instructionsPage.loading"))
                    .webText(14).foregroundStyle(AppTheme.textMuted).frame(maxWidth: .infinity).padding(.top, 32)
            }
        }
        .task(id: partId) {
            guard let token = try? await auth.getAccessTokenSilently() else { return }
            do {
                followers = try await PartService.followers(token: token, partId: partId)
            } catch {
                failed = true
            }
        }
    }
}
