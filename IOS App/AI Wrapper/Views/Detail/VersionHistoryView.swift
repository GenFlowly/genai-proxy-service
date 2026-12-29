import SwiftUI

// MARK: - Labels (VersionHistory.tsx, VersionDraftFrame.tsx)

enum VersionLabels {
    /// What a version's reason needs to know of the item: the names of the parts it places, and the
    /// reader (a re-render someone else's part commit made names them).
    struct ReasonContext {
        var partName: (String) -> String? = { _ in nil }
        var selfId: String?
    }

    /// Why a version of a `type` item ("agents", "instructions", "memories") was made, as its title:
    /// "Created", "Restored v3", or for an instruction the server re-rendered, "Citations v5 · automatic".
    static func reason(_ summary: VersionSummary, type: String, context: ReasonContext = ReasonContext()) -> String {
        let details = summary.details ?? [:]
        let part = { details["partId"].flatMap(context.partName) ?? L("instructionsPage.reason.aPart") }
        switch summary.reason {
        case "PART_UPDATED":
            let version = details["to"] ?? "?"
            if let author = summary.authorName, let selfId = context.selfId, summary.authorId != selfId {
                return L("instructionsPage.reason.partUpdatedBy", ["name": part(), "version": version, "author": author])
            }
            return L("instructionsPage.reason.partUpdated", ["name": part(), "version": version])
        case "PART_REMOVED": return L("instructionsPage.reason.partRemoved", ["name": part()])
        case "BASELINE": return L("versionHistory.reason.baseline")
        case "CREATED": return L("versionHistory.reason.created")
        case "RESTORED": return L("versionHistory.reason.restored", ["version": details["restoredFrom"] ?? "?"])
        case "FORKED":
            return L(type == "agents" ? "versionHistory.reason.forked" : "versionHistory.reason.forkedCopy",
                     ["version": details["forkedFromVersion"] ?? "?"])
        case "IMPORTED": return L("versionHistory.reason.imported")
        case "ADMIN": return L("versionHistory.reason.admin")
        case "SYSTEM": return L("versionHistory.reason.system")
        case "LEARNED": return L("versionHistory.reason.learned")
        case "MOVED": return L("versionHistory.reason.moved")
        case "COPIED": return L("versionHistory.reason.copied")
        case "REMOVED_FROM_PROJECT": return L("versionHistory.reason.removedFromProject")
        default: return L("versionHistory.reason.committed")
        }
    }

    /// The version you're on, or that your draft changes it, counted from the version it started from.
    static func draftStatus(changed: Bool, draftBase: Int?, published: Int) -> String {
        if published == 0 { return L("versionDraft.draftNew") }
        return changed
            ? L("versionDraft.changesSince", ["version": draftBase ?? published])
            : L("versionDraft.current", ["version": published])
    }

    static func saveState(_ status: DraftSaveStatus?) -> String? {
        switch status {
        case .saving: return L("versionDraft.saving")
        case .saved: return L("versionDraft.saved")
        case .failed: return L("versionDraft.failed")
        case nil: return nil
        }
    }

    /// A draft from before the latest commit can't be committed: restore or discard it. One that is
    /// behind only by parts re-rendered since (`rebaseable`) commits onto the latest.
    static func staleWarning(draftBase: Int?, published: Int, rebaseable: Bool = false) -> String? {
        guard !rebaseable, let draftBase, draftBase < published else { return nil }
        return L("serverMessages.VERSION_CHANGED_SINCE_DRAFT", ["base": draftBase, "current": published])
    }
}

/// A text action in a version's row: "Restore", "Discard", "Cancel".
struct VersionTextButton: View {
    let label: String
    var disabled = false
    var id: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(label).webText(14, 500).foregroundStyle(disabled ? AppTheme.textMuted : AppTheme.primary)
                .frame(minHeight: 36)
        }
        .buttonStyle(WebPressStyle())
        .disabled(disabled)
        .accessibilityIdentifier(id ?? "")
    }
}

/// A note about your draft with what you can do about it, in one bordered box.
struct VersionNotice<Actions: View>: View {
    let text: String
    var id = "version-notice"
    @ViewBuilder var actions: Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(text).webText(14, lineHeight: 20).foregroundStyle(AppTheme.textPrimary)
            FlowLayout(spacing: 16, lineSpacing: 0) { actions }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(AppTheme.border, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(id)
    }
}

/// What a kind of item adds to a version in the shared history: facts shown first, and its
/// own title, chat, move and inference link (a memory: what it was learned from, where it
/// moved).
struct VersionParts {
    var title: String?
    var conversation: (id: String, title: String?, available: Bool)?
    var facts: [TimelineFact] = []
    var move: (from: String, to: String)?
    var inference: (label: String, action: () -> Void)?
}

// MARK: - History (VersionHistory.tsx)

/// Every version of an item, newest first: why it was made, who made it and its commit
/// message. Tick two to compare them; restore one into your draft. The same for agents,
/// instructions and memories.
struct VersionHistoryView: View {
    @EnvironmentObject var auth: AuthStore
    /// The kind of item as the server's path says it ("instructions").
    let type: String
    let entityId: String
    /// Whether you may restore versions into your draft.
    let editable: Bool
    /// After Restore put a version into your draft: open the editor on it.
    var onRestored: (Int) -> Void = { _ in }
    var onOpenDraft: (() -> Void)?
    /// Shows a version on its own; adds a View link to each older one.
    var onView: ((Int) -> Void)?
    var describe: ((VersionSummary) -> VersionParts)?
    var reasonContext = VersionLabels.ReasonContext()
    /// How a linked chat reads when it has no title, or is gone.
    var conversationLabels: (untitled: String, deleted: String) = ("", "")
    var onOpenConversation: (String) -> Void = { _ in }

    private static let page = 50

    @State private var versions: [VersionSummary] = []
    @State private var published: Int?
    @State private var draft: DraftSummary?
    @State private var nextBefore: Int?
    @State private var loading = true
    @State private var error: String?
    @State private var picked: [Int] = []
    @State private var texts: [Int: String] = [:]
    @State private var confirming: Int?
    @State private var confirmingDiscard = false
    @State private var busy = false

    /// The two versions picked, older first.
    private var pair: [Int] { picked.sorted() }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            DetailIntro(text: L("versionHistory.intro"))
            if let draft, editable { draftNotice(draft) }
            if let error {
                Text(error).webText(14, lineHeight: 20).foregroundStyle(AppTheme.danger).padding(.horizontal, 4)
                    .accessibilityIdentifier("version-history-error")
            }
            if pair.count == 2 { compare }
            if loading && versions.isEmpty {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 24)
            }
            if !versions.isEmpty {
                TimelineView(
                    entries: versions.map(entry),
                    untitled: conversationLabels.untitled,
                    deleted: conversationLabels.deleted,
                    onOpenConversation: onOpenConversation
                )
            }
            if let nextBefore {
                VersionTextButton(label: L("versionHistory.older"), disabled: loading, id: "version-history-more") {
                    Task { await load(before: nextBefore) }
                }
                .padding(.horizontal, 4)
            }
        }
        .task(id: entityId) { await load(before: nil) }
        .task(id: pair) { await loadTexts() }
    }

    private func draftNotice(_ draft: DraftSummary) -> some View {
        VersionNotice(text: L("versionHistory.draftNotice", ["version": draft.baseVersion]), id: "version-history-draft") {
            if let onOpenDraft {
                VersionTextButton(label: L("versionHistory.openDraft"), id: "version-history-open-draft", action: onOpenDraft)
            }
            if confirmingDiscard {
                Text(L("versionHistory.discardConfirm")).webText(14, lineHeight: 20).foregroundStyle(AppTheme.textPrimary)
                    .frame(minHeight: 36)
                VersionTextButton(label: L("versionHistory.discard"), disabled: busy, id: "version-history-discard-confirm") {
                    Task { await discard(draft) }
                }
                VersionTextButton(label: L("versionHistory.cancel")) { confirmingDiscard = false }
            } else {
                VersionTextButton(label: L("versionHistory.discardDraft"), id: "version-history-discard") { confirmingDiscard = true }
            }
        }
    }

    private var compare: some View {
        let older = pair[0], newer = pair[1]
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text(L("versionHistory.compareTitle", ["older": older, "newer": newer])).webText(15, 600).foregroundStyle(AppTheme.textPrimary)
                Spacer()
                VersionTextButton(label: L("versionHistory.closeCompare")) { picked = [] }
            }
            Text(L("versionHistory.compareNote")).webText(12.5, lineHeight: 18).foregroundStyle(AppTheme.textMuted)
            if let before = texts[older], let after = texts[newer] {
                if before == after {
                    Text(L("versionHistory.same")).webText(14).foregroundStyle(AppTheme.textMuted)
                } else {
                    DiffText(before: before, after: after)
                        .accessibilityIdentifier("version-history-diff")
                }
            } else {
                Text(L("versionHistory.loading")).webText(14).foregroundStyle(AppTheme.textMuted)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(AppTheme.border, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("version-history-compare")
    }

    private func entry(_ summary: VersionSummary) -> TimelineEntryItem {
        let current = summary.version == published
        let described = describe?(summary) ?? VersionParts()
        var facts = described.facts
        if let message = summary.message, !message.isEmpty {
            facts.append(TimelineFact(label: L("versionHistory.message"), value: .text(message)))
        }
        if let author = summary.authorName ?? (summary.authorId == "System" ? L("versionHistory.system") : nil) {
            facts.append(TimelineFact(label: L("versionHistory.by"), value: .text(author)))
        }
        var item = TimelineEntryItem(
            id: "v\(summary.version)",
            title: described.title ?? VersionLabels.reason(summary, type: type, context: reasonContext),
            badge: current ? L("versionHistory.publishedBadge", ["version": summary.version]) : "v\(summary.version)",
            current: current,
            date: MemoryLabels.date(summary.createdAt),
            facts: facts
        )
        item.conversation = described.conversation
        item.move = described.move
        item.inference = described.inference
        if let onView, !current {
            item.view = (label: L("versionHistory.view", ["version": summary.version]), action: { onView(summary.version) })
        }
        item.extra = AnyView(actions(summary, current: current))
        return item
    }

    private func actions(_ summary: VersionSummary, current: Bool) -> some View {
        let version = summary.version
        return FlowLayout(spacing: 16, lineSpacing: 0) {
            HStack(spacing: 8) {
                WebCheckbox(isOn: picked.contains(version), size: 16, label: L("versionHistory.compare")) { _ in togglePick(version) }
                    .accessibilityIdentifier("version-history-pick-\(version)")
                Text(L("versionHistory.compare")).webText(14).foregroundStyle(AppTheme.textPrimary)
                    .onTapGesture { togglePick(version) }
            }
            .frame(minHeight: 36)
            if editable && (!current || draft != nil) {
                if confirming == version {
                    Text(L(draft != nil ? "versionHistory.restoreReplaces" : "versionHistory.restoreInto", ["version": version]))
                        .webText(14, lineHeight: 20).foregroundStyle(AppTheme.textPrimary)
                        .frame(minHeight: 36)
                    VersionTextButton(label: L("versionHistory.restore"), disabled: busy, id: "version-history-restore-confirm-\(version)") {
                        Task { await restore(version) }
                    }
                    VersionTextButton(label: L("versionHistory.cancel")) { confirming = nil }
                } else {
                    VersionTextButton(label: L("versionHistory.restoreVersion", ["version": version]), id: "version-history-restore-\(version)") {
                        confirming = version
                    }
                }
            }
        }
    }

    private func togglePick(_ version: Int) {
        if picked.contains(version) {
            picked.removeAll { $0 == version }
        } else {
            picked = Array((picked + [version]).suffix(2))
        }
    }

    private func load(before: Int?) async {
        loading = true
        defer { loading = false }
        do {
            let token = try await auth.getAccessTokenSilently()
            let page = try await VersioningService.history(token: token, type: type, id: entityId, before: before, limit: Self.page)
            versions = before == nil ? page.versions : versions + page.versions
            published = page.publishedVersion
            draft = page.draft
            nextBefore = page.nextBefore
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func loadTexts() async {
        let missing = pair.filter { texts[$0] == nil }
        guard pair.count == 2, !missing.isEmpty else { return }
        do {
            let token = try await auth.getAccessTokenSilently()
            for version in missing {
                let detail = try await VersioningService.version(token: token, type: type, id: entityId, version: version, as: AnySnapshot.self)
                texts[version] = detail.text
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func restore(_ version: Int) async {
        busy = true
        defer { busy = false }
        do {
            let token = try await auth.getAccessTokenSilently()
            _ = try await VersioningService.restore(
                token: token, type: type, id: entityId,
                request: RestoreVersionRequest(version: version, rev: draft?.rev),
                as: AnySnapshot.self
            )
            confirming = nil
            onRestored(version)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func discard(_ draft: DraftSummary) async {
        busy = true
        defer { busy = false }
        do {
            let token = try await auth.getAccessTokenSilently()
            _ = try await VersioningService.discardDraft(token: token, type: type, id: entityId, rev: draft.rev, as: AnySnapshot.self)
            confirmingDiscard = false
            await load(before: nil)
        } catch {
            self.error = error.localizedDescription
        }
    }
}
