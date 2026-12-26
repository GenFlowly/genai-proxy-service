import SwiftUI

/// Node-type metadata shared by the agent cards and the editor (NODE_TYPE_META).
struct NodeTypeMeta {
    let icon: String
    let label: String
    let hex: String

    /// `${color}22` / `${color}55` on the icon tile.
    var fill: Color { Color(hex: hex).opacity(0x22 / 255) }
    var stroke: Color { Color(hex: hex).opacity(0x55 / 255) }

    static func meta(for nodeType: String) -> NodeTypeMeta {
        switch nodeType {
        case "QUERY_ANALYZER": return .init(icon: "🔍", label: L("agentsPage.nodeTypes.queryAnalyzer"), hex: "#4f86f7")
        case "QUERY_REWRITER": return .init(icon: "✏️", label: L("agentsPage.nodeTypes.queryRewriter"), hex: "#7c5cfc")
        case "RETRIEVAL": return .init(icon: "📦", label: L("agentsPage.nodeTypes.retrieval"), hex: "#2ecc71")
        case "RESULT_RANKER": return .init(icon: "📊", label: L("agentsPage.nodeTypes.resultRanker"), hex: "#f39c12")
        case "RESPONSE_GENERATOR": return .init(icon: "💬", label: L("agentsPage.nodeTypes.responseGenerator"), hex: "#e74c3c")
        case "RESPONSE_GENERATOR_WITH_REFLECTION": return .init(icon: "🪞", label: L("agentsPage.nodeTypes.reflectiveGenerator"), hex: "#e67e22")
        case Agent.codingAgentNodeType: return .init(icon: "💻", label: L("agentsPage.nodeTypes.codingAgent"), hex: "#C2189F")
        default: return .init(icon: "⚙️", label: nodeType, hex: "#6b7280")
        }
    }
}

extension AgentCategory {
    var labelKey: String {
        switch self {
        case .conversation: return "agentsPage.categories.conversation"
        case .code: return "agentsPage.categories.code"
        case .memory: return "agentsPage.categories.memory"
        case .titleCreator: return "agentsPage.categories.titleCreator"
        case .instructions: return "agentsPage.categories.instructions"
        }
    }

    /// The web's icon for the category, or an SF Symbol where the app's icon set has none.
    var menuIcon: Image {
        switch self {
        case .conversation: return Image("chat-bubble")
        case .code: return Image(systemName: "chevron.left.forwardslash.chevron.right")
        case .memory: return Image("brain")
        case .titleCreator: return Image("tag")
        case .instructions: return Image("document-text")
        }
    }
}

/// AgentsPage on a phone: loop tiles under the transparent MobileHeader, with the categories
/// in its hamburger. Tapping a tile opens its steps; the header's three dots open the picked
/// agent's details and the desktop link. Agents are created and changed on a desktop.
struct AgentsPageView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var ai: AIStore
    @EnvironmentObject var toasts: ToastCenter
    @Environment(\.mobileHeaderInset) private var headerInset

    @State private var isLoading = true
    @State private var expandedIds: Set<String> = []
    @State private var selectedId: String?
    @State private var isDetailsOpen = false

    /// The agent badged Default: the one a chat runs, out of the Conversation agents. A Code agent
    /// runs on Build, never in a chat, so it isn't the default even as the account's own.
    static func defaultId(in ai: AIStore) -> String? {
        ai.effectiveAgentId
    }

    private var defaultId: String? { Self.defaultId(in: ai) }

    private var categoryAgents: [Agent] {
        ai.agents.filter { $0.resolvedCategory == router.agentsCategory }
    }

    private var visibleAgents: [Agent] {
        categoryAgents.filter(router.agentsOwnership.includes)
    }

    /// The agent the details sheet shows: the last tile tapped, else the first one listed.
    private var detailsAgent: Agent? {
        visibleAgents.first { $0.graphId == selectedId } ?? visibleAgents.first
    }

    /// Signed in, with or without the account id /onboard brings: until it has, the page shows
    /// its loading state.
    private var showsAgents: Bool {
        #if DEBUG
        if CommandLine.arguments.contains("--mock-agents") { return true }
        #endif
        return auth.isAuth0Authenticated
    }

    private func createdBy(_ agent: Agent) -> String {
        if agent.isSystem == true { return L("agentsPage.agentTile.createdBySystem") }
        guard let name = auth.customerName, !name.isEmpty else { return L("agentsPage.agentTile.createdByYou") }
        return name
    }

    var body: some View {
        ZStack(alignment: .top) {
            Group {
                if !showsAgents {
                    LoginRequiredView()
                } else {
                    list
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            MobileHeader(
                title: L("agentsPage.agentsPage.title"),
                trailingAction: detailsAgent == nil ? nil : MobileHeaderTrailingAction(
                    icon: "more-vertical",
                    label: L("agentsPage.detailsSheet.openAriaLabel"),
                    identifier: "agents-details-button",
                    action: { isDetailsOpen = true }
                ),
                onMenuClick: router.openPageMenu
            ) {
                Text(L("agentsPage.agentsPage.headerSubtitle", [
                    "category": L(router.agentsCategory.labelKey), "n": categoryAgents.count,
                ]))
            }
        }
        .statusBarBand()
        .background(AppTheme.background)
        .sheet(isPresented: $isDetailsOpen) {
            if let agent = detailsAgent {
                AgentDetailsSheet(
                    agent: agent,
                    path: AgentPath(agent: agent),
                    createdBy: createdBy(agent),
                    onUseInChat: agent.resolvedCategory == .conversation ? { useInChat(agent) } : nil,
                    onEdit: {
                        isDetailsOpen = false
                        router.navigate(.editAgent(agent))
                    },
                    onClose: { isDetailsOpen = false }
                )
            }
        }
        // Again when the account id arrives: before /onboard answers there is nothing to load.
        .task(id: auth.customerId) { await load() }
    }

    private var list: some View {
        ScrollViewReader { proxy in
            ScrollView {
                content
                    .padding(.bottom, 24)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            // Scrolling to an id stops at the content margin: a revealed tile lands below the
            // overlay header.
            .contentMargins(.top, headerInset + 8, for: .scrollContent)
            .onChange(of: router.revealAgentId, initial: true) { _, id in
                guard let id else { return }
                expandedIds.insert(id)
                selectedId = id
                // A lazy row that isn't built yet is only found by its `ForEach` identity, the
                // agent's id.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(id, anchor: .top) }
                    router.revealAgentId = nil
                }
            }
        }
    }

    /// What the page shows: the loading state until the signed-in account's agents have been
    /// asked for, then the list, the empty state or the failure with its retry.
    enum Phase: Equatable {
        case loading, failed, empty, agents
    }

    static func phase(accountKnown: Bool, isLoading: Bool, loadFailed: Bool, hasAgents: Bool) -> Phase {
        if (isLoading || !accountKnown) && !hasAgents { return .loading }
        if loadFailed { return .failed }
        return hasAgents ? .agents : .empty
    }

    private var phase: Phase {
        Self.phase(accountKnown: auth.customerId != nil, isLoading: isLoading, loadFailed: ai.agentsLoadFailed, hasAgents: !ai.agents.isEmpty)
    }

    @ViewBuilder
    private var content: some View {
        switch phase {
        case .loading:
            stateContainer {
                ProgressView().accessibilityLabel(L("agentsPage.agentsPage.loadingAriaLabel"))
                stateText(L("agentsPage.agentsPage.loading"))
            }
        case .failed:
            stateContainer {
                Text("⚠️").font(DSFont.emoji(48))
                stateText(L("agentsPage.agentsPage.loadFailed"))
                Button { Task { await load() } } label: {
                    Text(L("agentsPage.agentsPage.retry"))
                        .webText(arial: 15, bold: true)
                        .foregroundStyle(AppTheme.textOnPrimary)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 8)
                        .background(AppTheme.primaryFill)
                        .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
                }
                .buttonStyle(WebPressStyle())
                .padding(.top, 4)
            }
        case .empty:
            emptyState(L("agentsPage.agentsPage.emptyTitle"), L("agentsPage.agentsPage.emptySubtitle"))
        case .agents:
            VStack(alignment: .leading, spacing: 0) {
                WrappingHStack(spacing: 8, lineSpacing: 8) {
                    AgentFilterChip(label: L("agentsPage.filters.allAgents"), value: .all)
                    AgentFilterChip(label: L("agentsPage.filters.createdByMe"), value: .mine)
                    AgentFilterChip(label: L("agentsPage.filters.templates"), value: .templates)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 4)
                if visibleAgents.isEmpty {
                    emptyState(L("agentsPage.agentsPage.noMatchesTitle"), L("agentsPage.agentsPage.noMatchesSubtitle"))
                } else {
                    LazyVStack(spacing: 12) {
                        ForEach(visibleAgents) { agent in
                            AgentTileView(
                                agent: agent,
                                path: AgentPath(agent: agent),
                                createdBy: createdBy(agent),
                                isEffectiveDefault: agent.graphId == defaultId,
                                isSelected: agent.graphId == selectedId,
                                isExpanded: expandedIds.contains(agent.graphId),
                                onToggle: { toggle(agent.graphId) }
                            )
                        }
                    }
                    .lazyStackForAudit("agents")
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                }
            }
        }
    }

    private func toggle(_ id: String) {
        withAnimation(.easeOut(duration: 0.2)) {
            if expandedIds.contains(id) {
                expandedIds.remove(id)
            } else {
                expandedIds.insert(id)
            }
            selectedId = id
        }
    }

    private func useInChat(_ agent: Agent) {
        isDetailsOpen = false
        Task {
            guard let token = try? await auth.getAccessTokenSilently() else { return }
            ai.selectAgent(id: agent.graphId, token: token) { toasts.showToast(L("sidebar.agentPickerWidget.failedToSave")) }
            auth.mergePreferences(preferredAgentId: agent.graphId)
            router.navigate(.chat)
        }
    }

    private func stateContainer<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(spacing: 16, content: content)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16)
            .padding(.vertical, 40)
            .frame(maxWidth: .infinity)
    }

    private func stateText(_ text: String) -> some View {
        Text(text).webText(17, 600).foregroundStyle(AppTheme.textPrimary)
    }

    private func emptyState(_ title: String, _ subtitle: String) -> some View {
        stateContainer {
            Text("🤖").font(DSFont.emoji(48))
            stateText(title)
            Text(subtitle)
                .webText(14.4, lineHeight: 23.04)
                .foregroundStyle(AppTheme.textMuted)
        }
    }

    private func load() async {
        isLoading = true
        let stillLoading = await Self.loadAgents(
            signedIn: auth.isAuth0Authenticated,
            customerId: auth.customerId,
            token: { try? await auth.getAccessTokenSilently() },
            fetch: { await ai.fetchAgents(token: $0, version: auth.cacheVersions?["agents"], force: true) }
        )
        // A load for an account that has since changed leaves the state to the newer one.
        if !Task.isCancelled { isLoading = stillLoading }
    }

    /// Loads the signed-in account's agents. Without the account id yet it loads nothing and the
    /// page stays loading, for the page's task to run again once the id arrives. Returns whether
    /// the page is still loading.
    static func loadAgents(signedIn: Bool, customerId: String?, token: () async -> String?, fetch: (String) async -> Void) async -> Bool {
        guard signedIn else { return false }
        guard customerId != nil else { return true }
        guard let token = await token() else { return false }
        await fetch(token)
        return false
    }
}

/// `Chip` with the `cta` + `selected` variants, sized up for touch in the menu.
struct AgentFilterChip: View {
    @EnvironmentObject var router: AppRouter
    let label: String
    let value: AgentOwnership
    var forMenu = false

    var body: some View {
        let active = router.agentsOwnership == value
        Button { router.agentsOwnership = value } label: {
            Text(label)
                .webText(arial: forMenu ? 13 : 11.2, bold: active)
                .kerning(forMenu ? 0 : 0.224)
                .foregroundStyle(active ? AppTheme.primary : AppTheme.textMuted)
                .padding(.horizontal, forMenu ? 12 : 10.6)
                .padding(.vertical, 4)
                .frame(minHeight: forMenu ? 36 : 21.2)
                .background(active ? AppTheme.primarySubtle : AppTheme.surfaceInset)
                .clipShape(Capsule())
                .overlay(Capsule().strokeBorder(active ? AppTheme.primary : AppTheme.border, lineWidth: 1))
                .contentShape(.accessibility, Capsule())
        }
        .buttonStyle(WebPressStyle())
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

/// The Agents page's L2 Menu: categories above that category's agents. Search filters by name
/// across every category, since the API doesn't index agents.
struct AgentsMenuContent: View {
    @EnvironmentObject var ai: AIStore
    @EnvironmentObject var router: AppRouter
    let onClose: () -> Void

    @State private var query = ""

    private var normalizedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }

    private var visibleAgents: [Agent] {
        ai.agents.filter { agent in
            router.agentsOwnership.includes(agent) && (normalizedQuery.isEmpty
                ? agent.resolvedCategory == router.agentsCategory
                : agent.name.lowercased().contains(normalizedQuery))
        }
    }

    var body: some View {
        MobileMenuBody(searchText: $query, searchPlaceholder: L("layout.mobileMenu.searchAgents")) {
            SidebarWidget(variant: .directory) { createRow }
            SidebarWidget(variant: .directory) { categoriesCard }
            SidebarWidget(variant: .directory) { agentsCard }
        }
    }

    /// Create agent (the web's menu action): a new agent opens in the editor.
    private var createRow: some View {
        Button {
            onClose()
            router.navigate(.newAgent)
        } label: {
            HStack(spacing: 8) {
                WebIcon(name: "compose", size: 18, color: AppTheme.primary)
                Text(L("agentsPage.agentsPage.createAgent"))
                    .webText(15, 500)
                    .foregroundStyle(AppTheme.primary)
                    .webTextAccessibilityFrame()
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 8)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(WebPressStyle())
        .accessibilityIdentifier("menu-create-agent-button")
    }

    private var categoriesCard: some View {
        VStack(alignment: .leading, spacing: 2) {
            MenuCardLabel(title: L("agentsPage.categories.sectionLabel"))
            ForEach(AgentCategory.allCases, id: \.self) { category in
                categoryRow(category)
            }
        }
        .padding(.bottom, 8)
    }

    private func categoryRow(_ category: AgentCategory) -> some View {
        let active = normalizedQuery.isEmpty && router.agentsCategory == category
        let count = ai.agents.filter { $0.resolvedCategory == category }.count
        return Button { router.agentsCategory = category } label: {
            HStack(spacing: 8) {
                category.menuIcon
                    .renderingMode(.template)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 18, height: 18)
                    .foregroundStyle(AppTheme.textMuted)
                    .accessibilityHidden(true)
                Text(L(category.labelKey))
                    .sidebarRowText(.directory, active: active)
                    .webTextAccessibilityFrame()
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(String(count))
                    .webText(arial: 12, lineHeight: 15.6)
                    .foregroundStyle(AppTheme.textMuted)
                    .webTextAccessibilityFrame()
                    .padding(.horizontal, 8)
                    .padding(.vertical, 1.6)
                    .background(AppTheme.surfaceInset)
                    .clipShape(Capsule())
            }
            .padding(.horizontal, 8)
            .frame(minHeight: SidebarRowTokens.directory.minHeight)
            .sidebarRowFill(.directory, active: active)
            .contentShape(Rectangle())
        }
        .buttonStyle(SidebarRowPressStyle(.directory))
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private var agentsCard: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Text(L("agentsPage.menu.agents").uppercased())
                    .webText(arial: 12, bold: true)
                    .kerning(0.6)
                    .foregroundStyle(AppTheme.textMuted)
                    .webTextAccessibilityFrame()
                    .frame(maxWidth: .infinity, alignment: .leading)
                AgentFilterChip(label: L("agentsPage.filters.allAgents"), value: .all, forMenu: true)
                AgentFilterChip(label: L("agentsPage.filters.createdByMe"), value: .mine, forMenu: true)
            }
            .padding(.horizontal, 8)
            .frame(height: 52)

            if visibleAgents.isEmpty {
                Text(L("agentsPage.menu.noAgents"))
                    .webText(13.6, lineHeight: 20.4)
                    .foregroundStyle(AppTheme.textMuted)
                    .padding(.vertical, 16)
                    .frame(maxWidth: .infinity)
            } else {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(visibleAgents) { agent in
                        agentRow(agent)
                    }
                }
                .padding(.bottom, 8)
            }
        }
    }

    private func agentRow(_ agent: Agent) -> some View {
        Button {
            router.agentsCategory = agent.resolvedCategory
            router.revealAgentId = agent.graphId
            onClose()
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                WebTruncatedLine(agent.name)
                    .sidebarRowText(.directory)
                    .webTextAccessibilityFrame()
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(L(agent.isSystem == true ? "agentsPage.menu.systemReadOnly" : "agentsPage.menu.createdByYou"))
                    .webText(arial: 11.52, lineHeight: 13.824)
                    .foregroundStyle(AppTheme.textMuted)
                    .webTextAccessibilityFrame()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 9.6)
            .frame(minHeight: SidebarRowTokens.directory.minHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(SidebarRowPressStyle(.directory))
    }
}

/// `/agents/:graphId` and `/agents/new` on a phone: the link to open on a desktop.
struct AgentDesktopNoticeView: View {
    @EnvironmentObject var router: AppRouter
    @Environment(\.mobileHeaderInset) private var headerInset
    /// Nil for `/agents/new`.
    let graphId: String?

    @State private var copied = false

    static func desktopURL(graphId: String?) -> String {
        AppConfig.webAppURL
            .appendingPathComponent("agents")
            .appendingPathComponent(graphId ?? "new")
            .absoluteString
    }

    private var url: String { Self.desktopURL(graphId: graphId) }

    var body: some View {
        PageScaffold(title: L("agentsPage.graphEditorPage.desktopNeededTitle")) {
            // Centered in the page, and scrolling once larger text makes it taller than the page.
            GeometryReader { page in
                ScrollView {
                    notice.frame(minHeight: page.size.height)
                }
                .scrollBounceBehavior(.basedOnSize)
            }
        }
        .edgeSwipeBack { router.navigate(.agents) }
    }

    private var notice: some View {
        VStack(spacing: 12) {
            Text("🖥️").font(DSFont.emoji(40))
                .accessibilityDecoration()
            Text(L("agentsPage.graphEditorPage.desktopNeededTitle"))
                .webText(20, 700)
                .foregroundStyle(AppTheme.textPrimary)
            Text(L(graphId == nil ? "agentsPage.graphEditorPage.desktopNeededCreateBody" : "agentsPage.graphEditorPage.desktopNeededEditBody"))
                .webText(15, lineHeight: 22.5)
                .foregroundStyle(AppTheme.textMuted)
            Text(verbatim: url)
                .font(DSFont.mono(14))
                .foregroundStyle(AppTheme.textPrimary)
                .textSelection(.enabled)
                .padding(.horizontal, 13)
                .padding(.vertical, 9)
                .frame(maxWidth: 416)
                .background(AppTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
                .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
                .accessibilityIdentifier("agent-desktop-url")
            Button {
                UIPasteboard.general.string = url // nosemgrep: ios-pasteboard-general -- the editor's web address, to open on the person's computer through Universal Clipboard; it holds no content (UA-712)
                copied = true
            } label: {
                Text(L(copied ? "common.copyToClipboard.copied" : "common.copyToClipboard.copy"))
                    .webText(arial: 15, bold: true)
                    .foregroundStyle(AppTheme.textPrimary)
                    .padding(.horizontal, 21)
                    .padding(.vertical, 9)
                    .background(AppTheme.surface)
                    .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
                    .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
            }
            .buttonStyle(WebPressStyle())
            .task(id: copied) {
                guard copied else { return }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                if !Task.isCancelled { copied = false }
            }
            Button { router.navigate(.agents) } label: {
                Text(L("agentsPage.graphEditorPage.backToAgents"))
                    .webText(15, 600)
                    .foregroundStyle(AppTheme.textOnPrimary)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 8)
                    .background(AppTheme.primaryFill)
                    .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
            }
            .buttonStyle(WebPressStyle())
            .padding(.top, 8)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24)
        .padding(.top, headerInset)
        .padding(.bottom, 32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - Badges shared with the editor

struct AgentSystemBadge: View {
    var size: CGFloat = 12
    var horizontalPadding: CGFloat = 11
    var verticalPadding: CGFloat = 4.2
    var kerning: CGFloat = 0.24

    var body: some View {
        Text(L("agentsPage.agentCard.systemBadge"))
            .webText(size, 600)
            .kerning(kerning)
            .foregroundStyle(AppTheme.systemBadgeText)
            .fixedSize()
            .padding(.horizontal, horizontalPadding)
            .padding(.vertical, verticalPadding)
            .background(Color(red: 243 / 255, green: 156 / 255, blue: 18 / 255).opacity(0.12))
            .clipShape(Capsule())
            .overlay(Capsule().strokeBorder(Color(red: 243 / 255, green: 156 / 255, blue: 18 / 255).opacity(0.5), lineWidth: 1))
    }
}

struct AgentDefaultBadge: View {
    var size: CGFloat = 12
    var horizontalPadding: CGFloat = 11
    var verticalPadding: CGFloat = 4.2
    var kerning: CGFloat = 0.24

    var body: some View {
        Text(L("agentsPage.agentCard.defaultBadge"))
            .webText(size, 600)
            .kerning(kerning)
            .foregroundStyle(AppTheme.primary)
            .fixedSize()
            .padding(.horizontal, horizontalPadding)
            .padding(.vertical, verticalPadding)
            .background(AppTheme.primarySubtle)
            .clipShape(Capsule())
            .overlay(Capsule().strokeBorder(AppTheme.primary, lineWidth: 1))
    }
}

/// `.nodeIcon`: 32pt tile tinted with the node type's color.
struct NodeIconTile: View {
    let meta: NodeTypeMeta

    var body: some View {
        Text(meta.icon)
            .font(.system(size: 16))
            .frame(width: 32, height: 32)
            .background(meta.fill)
            .clipShape(RoundedRectangle(cornerRadius: DSRadius.sm))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.sm).strokeBorder(meta.stroke, lineWidth: 1))
    }
}
