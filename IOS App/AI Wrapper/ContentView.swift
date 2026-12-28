//
//  ContentView.swift
//  AI Wrapper
//
//  App shell mirroring the web app's mobile layout: routed full-screen pages under a
//  transparent MobileHeader, plus the full-screen menu and AI-config overlays, and the
//  swipe from the left edge that brings a menu in.
//

import SwiftUI

struct ContentView: View {
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var conversation: ConversationStore
    @EnvironmentObject var toasts: ToastCenter
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Not the screen's: they differ in iPad split view and Stage Manager. Starts from the
    /// scene so the first layout already has it, and the keyboard's inset cancels out.
    @State private var windowHeight = UIApplication.shared.connectedScenes
        .compactMap { ($0 as? UIWindowScene)?.effectiveGeometry.coordinateSpace.bounds.height }
        .first ?? 0
    @State private var windowWidth = UIApplication.shared.connectedScenes
        .compactMap { ($0 as? UIWindowScene)?.effectiveGeometry.coordinateSpace.bounds.width }
        .first ?? 0
    /// The session restores synchronously from the Keychain, so there's nothing to hold the splash
    /// for (the web waits on Auth0); it only softens the cut from the launch screen.
    @State private var isSplashVisible = true
    /// The menu a finger is dragging in from the left edge, and how far.
    @State private var edgeDrag: (menu: MenuLayer, translation: CGFloat)?
    @State private var isDialogShown = false
    /// How far the page's overlay header reaches down the page, as the header measures it.
    @State private var mobileHeaderInset = mobileHeaderHeight

    var body: some View {
        // First-run FTUE gate (web AppContent): a brand-new account (onboarding flag
        // false) sees the wizard in place of the app until it finishes/skips.
        Group {
            if auth.isAuthenticated && auth.aiDataConsentRequired {
                // Before the wizard, whose key checks are the first calls to a provider.
                AiDataConsentView()
            } else if auth.isAuthenticated && !auth.onboardingCompleted {
                OnboardingWizard()
            } else {
                mainShell
            }
        }
        // Text follows a size change in place: views that build fonts read the scale.
        .onChange(of: dynamicTypeSize, initial: true) { _, size in TextScale.shared.update(for: size) }
        .background(TapOutsideEndsEditing())
        .overlay {
            if isSplashVisible {
                SplashView()
                    .transition(.opacity)
            }
        }
        .onAppear {
            // web: .splash-hidden's 250ms fade
            withAnimation(.easeOut(duration: 0.25)) { isSplashVisible = false }
        }
        .onChange(of: ObjectIdentifier(router), initial: true) {
            // A cited past conversation opens in the chat, at the reply the source came from.
            SourceOpener.shared.openConversation = { [router, conversation] id, messageId in
                router.navigate(.chat)
                Task { await conversation.openConversation(id, revealing: messageId) }
            }
        }
        // FTUE done: on to the Chat L2 Menu, wherever it started.
        .onChange(of: auth.onboardingCompleted) { previous, completed in
            if !previous, completed, auth.isAuthenticated { router.openWithL2Menu(.chat) }
        }
        .environment(\.windowHeight, windowHeight)
        .environment(\.windowWidth, windowWidth)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { windowWidth = $0 }
        .onGeometryChange(for: CGFloat.self) { $0.size.height + $0.safeAreaInsets.top + $0.safeAreaInsets.bottom } action: {
            windowHeight = $0
        }
    }

    private var mainShell: some View {
        ZStack {
            PersonsPage(toasts: toasts, auth: auth) { pageContent }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(AppTheme.background)
                .environment(\.allowsEdgeSwipe, !isDialogShown)
                // Larger text grows the header's pill; each page starts its content below it.
                .onPreferenceChange(MobileHeaderInsetKey.self) { mobileHeaderInset = $0 }
                .environment(\.mobileHeaderInset, mobileHeaderInset)

            if router.isRightSidebarOpen {
                RightSidebarModal()
                    .accessibilityElement(children: .contain)
                    .accessibilityAddTraits(.isModal)
                    .transition(.opacity)
                    .zIndex(5)
            }

            menus.zIndex(10)
        }
        .gesture(EdgeSwipeGesture(
            isEnabled: !router.isAppMenuOpen && !router.isRightSidebarOpen && !isDialogShown,
            yieldsToPageSwipe: true,
            onBegan: { edgeDrag = (router.isMobileMenuOpen ? .l1 : router.pageMenu, 0) },
            onChanged: { edgeDrag?.translation = $0 },
            onEnded: { commits in
                guard let menu = edgeDrag?.menu else { return }
                withAnimation(menuMotion) {
                    if commits { router.open(menu) }
                    edgeDrag = nil
                }
            }
        ))
        .onPreferenceChange(DialogShownKey.self) { isDialogShown = $0 }
        .noInternetState()
        .overlay(alignment: .topTrailing) { ToastOverlay() }
        // A keyboard left up would cover the menu's rows.
        .onChange(of: router.isMobileMenuOpen) { _, open in
            if open { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
        }
        .onChange(of: router.isAppMenuOpen) { _, open in
            if open { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
        }
    }

    /// Matches the web's SlidePanel: 250ms, cubic-bezier(0.2, 0, 0, 1).
    private var menuMotion: Animation? {
        reduceMotion ? nil : .timingCurve(0.2, 0, 0, 1, duration: 0.25)
    }

    /// The menus (z 100 and 101 on the web). They enter from the left and leave to the left, and
    /// follow the finger while an edge swipe drags one in. The L2 Menu is full width; over a
    /// page the L1 Menu is a drawer three quarters wide, with a scrim dimming what it leaves
    /// uncovered (SlidePanel `drawer`). Signed out it is the landing page, full width.
    private var menus: some View {
        ZStack {
            if router.isMobileMenuOpen || edgeDrag?.menu == .l2 {
                menuOverlay
                    .menuEdgeShadow()
                    .offset(x: dragOffset(.l2))
                    .transition(.asymmetric(
                        insertion: router.l2MenuAppearsInPlace ? .identity : .move(edge: .leading),
                        removal: .move(edge: .leading)
                    ))
                    .zIndex(10)
            }

            if router.isAppMenuOpen || edgeDrag?.menu == .l1 {
                if router.l1MenuIsDrawer {
                    Color.black.opacity(0.5)
                        .ignoresSafeArea()
                        .opacity(scrimOpacity)
                        .onTapGesture { router.isAppMenuOpen = false }
                        .accessibilityHidden(true)
                        .transition(.opacity)
                        .zIndex(19)
                    L1Menu(isDrawer: true)
                        .frame(width: l1DrawerWidth)
                        .menuEdgeShadow()
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .offset(x: dragOffset(.l1))
                        .transition(.move(edge: .leading))
                        .zIndex(20)
                } else {
                    L1Menu()
                        .menuEdgeShadow()
                        .offset(x: dragOffset(.l1))
                        .transition(.move(edge: .leading))
                        .zIndex(20)
                }
            }
        }
        .animation(menuMotion, value: router.isMobileMenuOpen)
        .animation(menuMotion, value: router.isAppMenuOpen)
    }

    private var l1DrawerWidth: CGFloat { L1Menu.drawerWidth(windowWidth: windowWidth) }

    /// The scrim dims in step with how far a dragged drawer is in.
    private var scrimOpacity: Double {
        guard let edgeDrag, edgeDrag.menu == .l1 else { return 1 }
        return min(1, edgeDrag.translation / l1DrawerWidth)
    }

    /// How far a menu has to travel to come fully in: its own width.
    private func dragOffset(_ menu: MenuLayer) -> CGFloat {
        guard let edgeDrag, edgeDrag.menu == menu else { return 0 }
        let width = menu == .l1 && router.l1MenuIsDrawer ? l1DrawerWidth : windowWidth
        return min(0, edgeDrag.translation - width)
    }

    @ViewBuilder
    private var menuOverlay: some View {
        let close = { router.isMobileMenuOpen = false }
        switch router.route {
        case .chat:
            MobileMenu(
                action: MobileMenuAction(label: L("conversation.conversationHeader.newChat")) {
                    conversation.resetConversation()
                    close()
                }
            ) {
                ChatMenuContent(onClose: close)
            }
        case .memory, .memoryDetail, .memoryEdit, .memoryHistory, .memoryUsage, .memoryInference, .newMemory:
            MobileMenu(
                action: MobileMenuAction(label: L("memoryPage.list.addMemory")) {
                    router.navigate(.newMemory)
                }
            ) {
                MemoryMenuContent(onClose: close)
            }
        case .settings:
            MobileMenu {
                SettingsSidebar(onNavigate: close)
            }
        case .agents:
            MobileMenu {
                AgentsMenuContent(onClose: close)
            }
        case .instructions, .instructionDetail, .instructionEdit, .instructionHistory, .instructionUsage, .parts, .partDetail, .partHistory, .partFollowers:
            MobileMenu(
                action: MobileMenuAction(label: L("instructionsPage.newInstruction")) {
                    router.startNewInstruction()
                }
            ) {
                InstructionsMenuContent(onClose: close)
            }
        case .editAgent, .agentHistory, .newAgent, .privacyPolicy, .support:
            // These pages have no L2 Menu; their hamburger opens the L1 Menu.
            EmptyView()
        }
    }

    @ViewBuilder
    private var pageContent: some View {
        switch router.route {
        case .chat:
            ChatView()
        case .memory:
            MemoryPageView()
        case .memoryDetail(let id, let version):
            MemoryDetailView(memoryId: id, version: version)
                .id("\(id)#\(version ?? 0)")
        case .memoryEdit(let id, let version):
            MemoryEditView(memoryId: id, version: version)
                .id("\(id)#\(version ?? 0)")
        case .memoryHistory(let id):
            MemoryHistoryView(memoryId: id)
        case .memoryUsage(let id):
            MemoryUsedInView(memoryId: id)
        case .memoryInference(let id, let runId):
            MemoryInferenceView(memoryId: id, runId: runId)
                .id("\(id)#\(runId)")
        case .newMemory:
            NewMemoryView(scope: router.memoryScope)
        case .agents:
            AgentsPageView()
        case .editAgent(let agent):
            EditAgentView(agent: agent)
                .id(agent.graphId)
        case .agentHistory(let agent):
            AgentHistoryView(agent: agent)
        case .newAgent:
            EditAgentView()
        case .instructions:
            InstructionsPageView()
        case .instructionDetail(let id, let version):
            InstructionDetailView(instructionId: id, version: version)
                .id("\(id)#\(version ?? 0)")
        case .instructionEdit(let id, let version):
            InstructionDetailView(instructionId: id, restoreFrom: version)
                .id(id.map { "\($0)#restore\(version ?? 0)" } ?? "new#\(router.newInstructionSession)")
        case .instructionHistory(let id):
            InstructionHistoryView(instructionId: id)
        case .instructionUsage(let id):
            InstructionUsedInView(instructionId: id)
        case .parts(let scope):
            PartsListView(scope: scope)
                .id(scope.rawValue)
        case .partDetail(let id):
            PartDetailView(partId: id)
                .id(id ?? "new-part#\(router.newInstructionSession)")
        case .partHistory(let id):
            PartHistoryView(partId: id)
        case .partFollowers(let id):
            PartFollowersView(partId: id)
        case .settings(let section):
            SettingsSectionPageView(section: section)
        case .privacyPolicy:
            PrivacyPolicyView()
        case .support:
            SupportView()
        }
    }
}

/// What a page holds goes with the person it is of, such as a message being written or an open sheet, and so does what it
/// still has to say.
struct PersonsPage<Page: View>: View {
    let toasts: ToastCenter
    @ObservedObject var auth: AuthStore
    @ViewBuilder let page: () -> Page

    var body: some View { Shown(toasts: toasts, auth: auth, page: page).id(auth.session) }

    private struct Shown: View {
        @StateObject private var toasts: PageToasts
        private let page: () -> Page

        init(toasts: ToastCenter, auth: AuthStore, page: @escaping () -> Page) {
            _toasts = StateObject(wrappedValue: PageToasts(app: toasts, auth: auth))
            self.page = page
        }

        var body: some View { page().environmentObject(toasts as ToastCenter) }
    }
}

/// Web equivalent: ProtectedRoute → loginWithRedirect. Shows a login prompt.
struct LoginRequiredView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var toasts: ToastCenter
    var message: String = ""

    var body: some View {
        VStack(spacing: 16) {
            if !message.isEmpty {
                Text(message).webText(16, 600).foregroundStyle(AppTheme.textPrimary)
            }
            PillButton(style: .primary, action: {
                Task {
                    do {
                        try await auth.login()
                    } catch Auth0Service.AuthError.cancelled {
                        // User dismissed the login sheet
                    } catch {
                        toasts.showToast(error.localizedDescription, duration: 6)
                    }
                }
            }, label: {
                WebIcon(name: "login", size: 18, color: AppTheme.textOnPrimary)
                Text(L("layout.mobileMenu.login"))
            })
            if auth.isOnboarding {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(AppTheme.background)
    }
}
