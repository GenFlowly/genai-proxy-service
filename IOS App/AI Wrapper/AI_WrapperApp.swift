//
//  AI_WrapperApp.swift
//  AI Wrapper
//

import SwiftUI

@main
struct AI_WrapperApp: App {
    @StateObject private var auth: AuthStore
    @StateObject private var ai = AIStore()
    // Held here, not observed: a new evaluation of this body gives the window a new environment,
    // and every text on the page is drawn again.
    @State private var conversation = ConversationStore()
    @State private var toasts = ToastCenter()
    @State private var router: AppRouter
    @State private var history = HistoryStore()
    @State private var memories = MemoriesStore()
    @AppStorage("theme") private var themeMode: ThemeMode = .system
    @Environment(\.scenePhase) private var scenePhase

    init() {
        // `AsyncImage` and the app's other `URLSession.shared` loads (attachment thumbnails among
        // them) keep responses in memory only. First, before anything creates the shared session.
        LegacyURLCache.removeFiles()
        AttachmentFiles.removeAll()
        URLCache.shared = URLCache(memoryCapacity: 32 * 1024 * 1024, diskCapacity: 0)
        LegacyDefaults.removeStaleValues()
        KeychainVault().migrateLegacyItems()
        #if DEBUG
        DebugBackend.startIfEnabled()
        #endif
        // After the debug backend, whose sign-in the store reads. The session restores from the
        // Keychain here, so the first frame is already the screen the app launches on. The session
        // alone decides it: the account's id is in the cache, which can be shut at launch.
        let auth = AuthStore()
        _auth = StateObject(wrappedValue: auth)
        _router = State(initialValue: AppRouter(signedIn: auth.isAuth0Authenticated))
        PrivacyShield.shared.install()
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(auth)
                .environmentObject(ai)
                .environmentObject(conversation)
                .environmentObject(toasts)
                .environmentObject(router)
                .environmentObject(history)
                .environmentObject(memories)
                .environment(\.openURL, OpenURLAction { url in ContentLinks.sanitized(url).map { .systemAction($0) } ?? .discarded })
                .preferredColorScheme(themeMode.colorScheme)
                .tint(AppTheme.primary)
                .onReceive(NotificationCenter.default.publisher(for: .changeUnconfirmed)) { _ in Task { await reloadLists() } }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in readProtectedData() }
                .onAppear {
                    AppObservability.start()
                    restoreSession()
                    conversation.configure(auth: auth, ai: ai, toasts: toasts, history: history)
                    ai.configure(auth: auth)
                    history.configure(auth: auth, toasts: toasts)
                    memories.configure(auth: auth, history: history)
                    auth.forgetOnLogout(ai: ai, conversation: conversation, history: history, memories: memories, toasts: toasts) { router = $0 }
                    ai.attach(customerId: auth.customerId)
                    #if DEBUG
                    applyDebugAgentPick()
                    #endif
                    ai.applyPreferences(auth.aiConfigPreferences, statuses: auth.aiVendorAPIKeyStatusList)
                    #if DEBUG
                    // Headless capture: jump to a route via the `-route <name>` launch arg.
                    if let route = UserDefaults.standard.string(forKey: "route") {
                        switch route {
                        case "history": router.openWithL2Menu(.chat)
                        case "chat": router.navigate(.chat)
                        case "memory": router.navigate(.memory)
                        case "agents": router.navigate(.agents)
                        case "instructions": router.navigate(.instructions)
                        case "instructionsmenu": router.openWithL2Menu(.instructions)
                        case "memorymenu": router.openWithL2Menu(.memory)
                        case "agentsmenu": router.openWithL2Menu(.agents)
                        case "parts": router.navigate(.parts(.mine))
                        case "sharedparts": router.navigate(.parts(.shared))
                        case "library": router.navigate(.parts(.library))
                        case "settings", "account": router.navigate(.settings(.account))
                        case "privacysettings": router.navigate(.settings(.privacy))
                        case "blocked": router.navigate(.settings(.blocked))
                        case "deletedata": router.navigate(.settings(.deleteData))
                        case "aikeys": router.navigate(.settings(.llmKeys))
                        case "embeddingkeys": router.navigate(.settings(.embeddingKeys))
                        case "vectordb": router.navigate(.settings(.vectorDb))
                        case "websearchkey": router.navigate(.settings(.webSearchKey))
                        case "defaults", "agents-defaults": router.navigate(.settings(.agents))
                        case "memorysettings": router.navigate(.settings(.memory))
                        case "contextsettings": router.navigate(.settings(.context))
                        case "searchindex": router.navigate(.settings(.searchIndex))
                        case "embeddingmodels": router.navigate(.settings(.embeddingModels))
                        case "usage": router.navigate(.settings(.usageLlm))
                        case "usageembedding": router.navigate(.settings(.usageEmbedding))
                        case "usagevectordb": router.navigate(.settings(.usageVectorDb))
                        case "usagewebsearch": router.navigate(.settings(.usageWebSearch))
                        case "tools": router.navigate(.settings(.tools))
                        case "connectors": router.navigate(.settings(.connectors))
                        case "developer": router.navigate(.settings(.developer))
                        case "settingsmenu": router.openWithL2Menu(.settings(.account))
                        case "privacy": router.navigate(.privacyPolicy)
                        case "support": router.navigate(.support)
                        default: break
                        }
                    }
                    // `-detailPage history|usage|edit` opens that child page of the instruction or memory below.
                    let detailPage = UserDefaults.standard.string(forKey: "detailPage")
                    if let insId = UserDefaults.standard.string(forKey: "instructionDetailId"), !insId.isEmpty {
                        switch detailPage {
                        case "history": router.navigate(.instructionHistory(insId))
                        case "usage": router.navigate(.instructionUsage(insId))
                        case "edit": router.navigate(.instructionEdit(insId))
                        default: router.navigate(.instructionDetail(insId))
                        }
                    }
                    if let partId = UserDefaults.standard.string(forKey: "partDetailId"), !partId.isEmpty {
                        router.navigate(.partDetail(partId))
                    }
                    if let memId = UserDefaults.standard.string(forKey: "memoryDetailId"), !memId.isEmpty {
                        switch detailPage {
                        case "history": router.navigate(.memoryHistory(memId))
                        case "usage": router.navigate(.memoryUsage(memId))
                        case "edit": router.navigate(.memoryEdit(memId))
                        default: router.navigate(.memoryDetail(memId))
                        }
                    }
                    if CommandLine.arguments.contains("--logout") { auth.logout() }
                    if CommandLine.arguments.contains("--show-onboarding") {
                        Task { @MainActor in
                            // Wait until onboard finishes (it sets onboardingCompleted
                            // from the server), THEN force the wizard open.
                            for _ in 0..<60 {
                                try? await Task.sleep(nanoseconds: 200_000_000)
                                if auth.isAuthenticated && !auth.isOnboarding { break }
                            }
                            try? await Task.sleep(nanoseconds: 400_000_000)
                            auth.onboardingCompleted = false
                        }
                    }
                    if CommandLine.arguments.contains("--show-ai-consent") {
                        Task { @MainActor in
                            for _ in 0..<60 {
                                try? await Task.sleep(nanoseconds: 200_000_000)
                                if auth.isAuthenticated && !auth.isOnboarding { break }
                            }
                            try? await Task.sleep(nanoseconds: 400_000_000)
                            auth.aiDataConsentRequired = true
                        }
                    }
                    if CommandLine.arguments.contains("--edit-first-agent") {
                        Task { @MainActor in
                            for _ in 0..<60 { if auth.isAuthenticated && !auth.isOnboarding { break }; try? await Task.sleep(nanoseconds: 200_000_000) }
                            await ai.fetchAgents(version: auth.cacheVersions?["agents"])
                            if let first = ai.conversationAgents.first { router.navigate(.editAgent(first)) }
                        }
                    }
                    // Headless capture: open the agent editor on `-editAgentId <graphId>`.
                    if let graphId = UserDefaults.standard.string(forKey: "editAgentId"), !graphId.isEmpty {
                        Task { @MainActor in
                            for _ in 0..<60 { if auth.isAuthenticated && !auth.isOnboarding { break }; try? await Task.sleep(nanoseconds: 200_000_000) }
                            if let token = try? await auth.getAccessTokenSilently(), let agent = try? await AgentsService.getAgent(token: token, graphId: graphId) {
                                router.navigate(.editAgent(agent))
                            }
                        }
                    }
                    if CommandLine.arguments.contains("--open-instruction-picker") {
                        Task { @MainActor in
                            for _ in 0..<40 { if auth.isAuthenticated { break }; try? await Task.sleep(nanoseconds: 200_000_000) }
                            router.isAppMenuOpen = false
                            router.showInstructionPicker = true
                        }
                    }
                    // Headless capture: load a specific conversation via `-conversationId <id>`.
                    if let cid = UserDefaults.standard.string(forKey: "conversationId"), !cid.isEmpty {
                        router.navigate(.chat)
                        Task { await conversation.loadConversation(cid) }
                    }
                    // Headless capture: pre-fill the composer via `-draftText <string>`.
                    if let draft = UserDefaults.standard.string(forKey: "draftText"), !draft.isEmpty {
                        router.navigate(.chat)
                        conversation.editorPrompt = draft
                    }
                    // Headless capture: auto-send a prompt via `-autoGenerate <string>`
                    // once onboard + preferences settle, to exercise live streaming.
                    if let autoPrompt = UserDefaults.standard.string(forKey: "autoGenerate"), !autoPrompt.isEmpty {
                        router.navigate(.chat)
                        Task { @MainActor in
                            for _ in 0..<50 {
                                if auth.isAuthenticated && !ai.selectedConfigs.isEmpty { break }
                                try? await Task.sleep(nanoseconds: 200_000_000)
                            }
                            guard !ai.selectedConfigs.isEmpty else { return }
                            let blockId = conversation.blocks.last(where: { $0.status == .draft && !$0.isLoading })?.conversationBlockId
                                ?? conversation.addNewBlock()
                            conversation.editorPrompt = ""
                            await conversation.generateResponsesStream(blockId: blockId, overridePrompt: autoPrompt)
                        }
                    }
                    if CommandLine.arguments.contains("--open-menu") {
                        router.openWithL2Menu(router.route)
                    }
                    if CommandLine.arguments.contains("--open-right-sidebar") {
                        router.isAppMenuOpen = false
                        router.isRightSidebarOpen = true
                    }
                    if CommandLine.arguments.contains("--mock-agents") {
                        ai.agents = AgentFixtures.all
                        router.navigate(.agents)
                    }
                    if CommandLine.arguments.contains("--mock-conversation") {
                        router.navigate(.chat)
                        conversation.conversationTitle = "Sorting algorithms compared"
                        conversation.conversationId = "mock"
                        conversation.blocks = DebugFixtures.conversation
                    }
                    // The canned conversation as someone else's, shared with you view only.
                    if CommandLine.arguments.contains("--mock-shared-view") {
                        conversation.conversationRole = .view
                        conversation.blocks = conversation.blocks.map { block in
                            var block = block
                            block.sender = DebugFixtures.sharedSender
                            return block
                        }
                    }
                    // Headless capture: one response card built from a shared activity
                    // fixture file (genai-engine/tests/fixtures/activity/*.json).
                    if let path = UserDefaults.standard.string(forKey: "mockActivityFile"),
                       let data = FileManager.default.contents(atPath: path),
                       let fixture = JSONValue.parse(data) {
                        router.navigate(.chat)
                        conversation.conversationTitle = "Activity fixture"
                        conversation.conversationId = "mock"
                        conversation.blocks = [DebugFixtures.activityFixtureBlock(fixture)]
                    }
                    // The same, streamed: the fixture's events arrive at their own pace.
                    if let path = UserDefaults.standard.string(forKey: "mockActivityReplay"),
                       let data = FileManager.default.contents(atPath: path),
                       let fixture = JSONValue.parse(data) {
                        router.navigate(.chat)
                        conversation.conversationTitle = "Activity replay"
                        conversation.conversationId = "mock"
                        DebugFixtures.replayActivity(fixture, into: conversation)
                    }
                    if CommandLine.arguments.contains("--mock-short-conversation") {
                        router.navigate(.chat)
                        conversation.conversationTitle = "Sorting algorithms compared"
                        conversation.conversationId = "mock"
                        conversation.blocks = DebugFixtures.shortConversation
                    }
                    if CommandLine.arguments.contains("--mock-math-conversation") {
                        router.navigate(.chat)
                        conversation.conversationTitle = "Knowledge distillation math"
                        conversation.conversationId = "mock"
                        conversation.blocks = DebugFixtures.mathConversation
                    }
                    if CommandLine.arguments.contains("--mock-two-turns") {
                        router.navigate(.chat)
                        conversation.conversationTitle = "Sorting algorithms compared"
                        conversation.conversationId = "mock"
                        conversation.blocks = DebugFixtures.twoTurnConversation
                    }
                    if CommandLine.arguments.contains("--mock-approval") {
                        router.navigate(.chat)
                        conversation.conversationTitle = "Fence-painting quote email"
                        conversation.conversationId = "mock"
                        conversation.blocks = DebugFixtures.approvalConversation
                        conversation.awaitingInputs["approval-1"] = DebugFixtures.approvalRequest
                    }
                    if CommandLine.arguments.contains("--mock-late-turn") {
                        router.navigate(.chat)
                        conversation.conversationId = "mock"
                        DebugFixtures.playLateTurn(into: conversation)
                    }
                    if CommandLine.arguments.contains("--mock-generating") {
                        conversation.blocks = conversation.blocks.map { block in
                            var block = block
                            block.status = .draft
                            block.isLoading = true
                            block.responseMessages = block.responseMessages.map { message in
                                var message = message
                                message.isLoading = true
                                return message
                            }
                            return block
                        }
                    }
                    if CommandLine.arguments.contains("--mock-project-chat") {
                        router.navigate(.chat)
                        history.projects = [Project(projectId: "mock-project", name: "Startup")]
                        conversation.startConversationInProject("mock-project")
                    }
                    if CommandLine.arguments.contains("--mock-new-chat") {
                        router.navigate(.chat)
                    }
                    // A build conversation opened by link, as the server returns it outside the Mac app.
                    if CommandLine.arguments.contains("--mock-build-conversation") {
                        router.navigate(.chat)
                        conversation.conversationTitle = "Fix the build"
                        conversation.conversationId = "mock-build"
                        conversation.opensInMacApp = true
                    }
                    // The editor as a signed-in user sees it: an instruction on its chip and a
                    // valid key, so send lights up once there is a draft
                    if CommandLine.arguments.contains("--mock-instruction") {
                        let instruction = InstructionResponse(id: "mock-instruction", version: 1, name: "General Purpose Assistant", instruction: "", icon: "🔍📋")
                        auth.customerInstructions = [instruction]
                        ai.selectedInstructionId = instruction.id
                        auth.aiVendorAPIKeyStatusList = [AIVendorAPIKeyStatus(aiVendor: "OPENAI", isAPIKeyValid: true)]
                    }
                    #endif
                }
                .onChange(of: auth.customerId) { _, newValue in
                    ai.attach(customerId: newValue)
                    #if DEBUG
                    applyDebugAgentPick()
                    #endif
                }
                .onChange(of: auth.aiConfigPreferences?.preferredModels) { _, _ in
                    ai.applyPreferences(auth.aiConfigPreferences, statuses: auth.aiVendorAPIKeyStatusList)
                }
                .onChange(of: auth.customerId) { _, _ in
                    ai.applyPreferences(auth.aiConfigPreferences, statuses: auth.aiVendorAPIKeyStatusList)
                }
                .onChange(of: auth.aiConfigPreferences?.preferredAgentId) { _, _ in
                    ai.applyPreferences(auth.aiConfigPreferences, statuses: auth.aiVendorAPIKeyStatusList)
                }
                .onChange(of: ai.systemPrompt) { _, _ in ai.persistSelections() }
                .onChange(of: ai.selectedInstructionId) { _, _ in ai.persistSelections() }
                .onChange(of: ai.selectedAgentId) { _, _ in ai.persistSelections() }
                .onOpenURL { url in handleDeepLink(url) }
                .onChange(of: scenePhase) { previous, phase in
                    if phase == .active {
                        // A notification missed while suspended: in front, the device is unlocked.
                        readProtectedData()
                    }
                    if phase == .active, previous == .background {
                        Task { await auth.checkSessionOnReturn() }
                        // Replies that finished while away show as unread.
                        Task { await history.refreshUnread() }
                    }
                }
        }
    }

    /// What was still shut when iOS started the app, before the device's first unlock: the cache's files and the session.
    private func readProtectedData() {
        CacheStore.shared.protectedDataAvailability(UIApplication.shared.isProtectedDataAvailable)
        CacheStore.shared.reopenIfNeeded()
        restoreSession()
        auth.restoreCachedAccount()
    }

    /// The app then opens as if it had been launched signed in, unless a link has opened a page of it already.
    private func restoreSession() {
        if auth.restoreSession(), !router.hasEnteredPage { router = AppRouter(signedIn: true) }
    }

    /// The lists as the server has them now.
    private func reloadLists() async {
        guard auth.isAuthenticated else { return }
        async let chats: Void = history.reload()
        async let memory: Void = memories.load()
        async let instructions: Void = auth.refreshInstructions(force: true)
        async let parts: Void = auth.refreshParts(force: true)
        _ = await (chats, memory, instructions, parts)
        await ai.fetchAgents(version: auth.cacheVersions?["agents"], force: true)
    }

    #if DEBUG
    /// Headless capture: this device's agent pick, via `-debugSelectedAgentId <id>`.
    private func applyDebugAgentPick() {
        guard auth.customerId != nil,
              let agentId = UserDefaults.standard.string(forKey: "debugSelectedAgentId"),
              !agentId.isEmpty else { return }
        ai.selectedAgentId = agentId
    }
    #endif

    /// Open a shared-conversation deep link: `<web-host>/chat/<id>` (universal
    /// link) or the custom callback scheme. Routes to chat and loads the id.
    private func handleDeepLink(_ url: URL) {
        let parts = url.pathComponents.filter { $0 != "/" }
        // …/chat/<conversationId>
        if let chatIdx = parts.firstIndex(of: "chat"), chatIdx + 1 < parts.count {
            let conversationId = parts[chatIdx + 1]
            router.navigate(.chat)
            Task { await conversation.loadConversation(conversationId) }
        }
    }
}
