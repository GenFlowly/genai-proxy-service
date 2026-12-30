import SwiftUI

/// The Instructions page's L2 Menu (InstructionsMenuContent in InstructionsSidebar.tsx): the
/// Instructions card with every instruction and how it's used, the Parts card (Mine, Shared with
/// me, Library), and the search at the bottom: below two characters it filters by name here,
/// from two it asks the server.
struct InstructionsMenuContent: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var ai: AIStore
    let onClose: () -> Void

    /// From this many characters the search is the server's.
    static let serverSearchMinChars = 2

    @State private var query = ""
    @State private var instructionsOpen = true
    @State private var partsOpen = true
    @State private var found: [InstructionResponse]?
    @State private var searchFailed = false
    @State private var notice: String?
    @State private var searchTask: Task<Void, Never>?

    private var trimmed: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var serverSearch: Bool { auth.isAuthenticated && trimmed.count >= Self.serverSearchMinChars }
    private var agentCounts: [String: Int] { InstructionLabels.agentCounts(ai.agents) }

    /// The route's instruction, the row marked as open.
    private var activeId: String? {
        switch router.route {
        case .instructionDetail(let id, _), .instructionHistory(let id), .instructionUsage(let id): return id
        case .instructionEdit(let id, _): return id
        default: return nil
        }
    }

    private var activeParts: PartScope? {
        if case .parts(let scope) = router.route { return scope }
        return nil
    }

    private var rows: [InstructionResponse] {
        let list = auth.customerInstructions
        guard !trimmed.isEmpty else { return InstructionLabels.sortedForMenu(list) }
        guard serverSearch else {
            let needle = trimmed.lowercased()
            return InstructionLabels.sortedForMenu(list.filter { $0.name.lowercased().contains(needle) })
        }
        let known = Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var seen = Set<String>()
        return (found ?? []).compactMap { item in
            guard seen.insert(item.id).inserted else { return nil }
            return known[item.id] ?? item
        }
    }

    var body: some View {
        MobileMenuBody(searchText: $query, searchPlaceholder: L("instructionsPage.search")) {
            instructionsCard
            if auth.isAuthenticated { partsCard }
        }
        .onChange(of: trimmed) { _, value in schedule(value) }
        .task {
            await auth.refreshInstructions()
            await auth.refreshParts()
            if auth.isAuthenticated { await ai.fetchAgents(version: auth.cacheVersions?["agents"]) }
        }
    }

    // MARK: Instructions

    private var instructionsCard: some View {
        SidebarWidget(variant: .directory, title: L("instructionsPage.cards.instructions"), collapsible: true, isExpanded: instructionsOpen, onToggle: { instructionsOpen.toggle() }) {
            HuggingScrollView {
                VStack(spacing: 0) {
                    SearchNotice(code: notice, onLeave: onClose).padding(.horizontal, 8).padding(.bottom, notice == nil ? 0 : 6)
                    let rows = rows
                    if rows.isEmpty {
                        Text(emptyText)
                            .webText(13.6, lineHeight: 20.4)
                            .foregroundStyle(AppTheme.textMuted)
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .accessibilityIdentifier("instructions-menu-empty")
                    }
                    ForEach(rows) { instruction in
                        instructionRow(instruction)
                    }
                }
                .padding(.horizontal, 4)
                .padding(.bottom, 4)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("instructions-card-menu")
    }

    private var emptyText: String {
        if serverSearch, searchFailed { return L("instructionsPage.searchFailed") }
        if serverSearch, found == nil { return L("instructionsPage.loading") }
        if !auth.isInstructionsLoaded, trimmed.isEmpty { return L("instructionsPage.loading") }
        return L(trimmed.isEmpty ? "instructionsPage.cards.noInstructions" : "instructionsPage.cards.noMatches")
    }

    private func instructionRow(_ instruction: InstructionResponse) -> some View {
        let active = instruction.id == activeId
        let name = instruction.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return Button {
            onClose()
            router.navigate(.instructionDetail(instruction.id))
        } label: {
            row(label: name.isEmpty ? L("instructionsPage.untitled") : name, muted: name.isEmpty,
                detail: InstructionLabels.rowDetail(instruction, agentCount: agentCounts[instruction.id] ?? 0), active: active)
        }
        .buttonStyle(SidebarRowPressStyle(.directoryMemory))
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier("instruction-row-\(instruction.id)")
    }

    // MARK: Parts

    private var partsCard: some View {
        SidebarWidget(variant: .directory, title: L("instructionsPage.cards.parts"), collapsible: true, isExpanded: partsOpen, onToggle: { partsOpen.toggle() }) {
            VStack(spacing: 0) {
                partsRow(.mine, label: L("instructionsPage.cards.mine"), count: count(auth.myParts, more: auth.partsHaveMore.contains(.mine)))
                partsRow(.shared, label: L("instructionsPage.cards.shared"), count: count(auth.sharedParts, more: auth.partsHaveMore.contains(.shared)))
                partsRow(.library, label: L("instructionsPage.cards.library"), detail: L("instructionsPage.cards.libraryDetail"))
            }
            .padding(.horizontal, 4)
            .padding(.bottom, 4)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("parts-card-menu")
    }

    /// "3", "100+" when the list holds a page of more, nothing when there are none.
    private func count(_ parts: [PartResponse], more: Bool) -> String? {
        let committed = parts.filter { $0.version > 0 }
        guard !committed.isEmpty else { return nil }
        return "\(committed.count)\(more ? "+" : "")"
    }

    /// A count is the menus' badge, as Memory's and Agents' counts are.
    private func partsRow(_ scope: PartScope, label: String, detail: String? = nil, count: String? = nil) -> some View {
        let active = activeParts == scope
        return Button {
            onClose()
            router.addingPartTo = nil
            router.navigate(.parts(scope))
        } label: {
            row(label: label, muted: false, detail: detail, count: count, active: active)
        }
        .buttonStyle(SidebarRowPressStyle(.directoryMemory))
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier("parts-row-\(scope.rawValue)")
    }

    private func row(label: String, muted: Bool, detail: String?, count: String? = nil, active: Bool) -> some View {
        HStack(spacing: 10) {
            WebTruncatedLine(label)
                .sidebarRowText(.directoryMemory, active: active)
                .foregroundStyle(muted ? AppTheme.textMuted : AppTheme.textPrimary)
                .webTextAccessibilityFrame()
                .frame(maxWidth: .infinity, alignment: .leading)
            if let detail {
                Text(detail)
                    .webText(arial: 13)
                    .foregroundStyle(AppTheme.textMuted)
                    .webTextAccessibilityFrame()
                    .lineLimit(1)
                    .fixedSize()
            }
            if let count {
                Text(count)
                    .webText(arial: 12)
                    .foregroundStyle(AppTheme.textMuted)
                    .webTextAccessibilityFrame()
                    .padding(.horizontal, 8)
                    .padding(.vertical, 1.6)
                    .background(AppTheme.surfaceInset)
                    .clipShape(Capsule())
            }
        }
        .padding(.horizontal, 8)
        .frame(minHeight: SidebarRowTokens.directoryMemory.minHeight)
        .sidebarRowFill(.directoryMemory, active: active)
        .contentShape(Rectangle())
    }

    // MARK: Search

    private func schedule(_ value: String) {
        searchTask?.cancel()
        found = nil
        searchFailed = false
        notice = nil
        guard value.count >= Self.serverSearchMinChars, auth.isAuthenticated else { return }
        searchTask = Task {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            do {
                let token = try await auth.getAccessTokenSilently()
                let results = try await InstructionService.searchInstructions(token: token, query: value)
                if !Task.isCancelled {
                    found = results.instructions
                    notice = results.notice
                }
            } catch {
                if !Task.isCancelled {
                    found = []
                    searchFailed = true
                }
            }
        }
    }
}
