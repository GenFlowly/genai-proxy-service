import Foundation
import SwiftUI
import Combine

enum AgentOwnership {
    case all, mine, templates

    func includes(_ agent: Agent) -> Bool {
        switch self {
        case .all: return true
        case .mine: return agent.isSystem != true
        case .templates: return agent.isTemplate == true
        }
    }
}

/// The two full-screen menus on phones: L1 is the app's menu, L2 the page's.
enum MenuLayer { case l1, l2 }

/// Mirrors react-router routes + LayoutContext below isNarrow: navigation happens through
/// the MobileHeader and the full-screen menu overlay. A person who signs out leaves theirs behind: the app goes on with a
/// new one, which starts on the landing page, and a page of the last person can't take the next one anywhere.
@MainActor
final class AppRouter: ObservableObject {
    /// A Settings page (settingsNav.ts). Tools keeps its page but isn't in the menu.
    enum SettingsSection: Hashable {
        case account, privacy, blocked, deleteData
        case llmKeys, embeddingKeys, vectorDb, webSearchKey
        case agents, memory, context, searchIndex, embeddingModels
        case usageLlm, usageEmbedding, usageVectorDb, usageWebSearch
        case developer
        case tools, connectors
    }

    enum Route: Equatable {
        case chat                      // "/chat"
        case memory                    // "/memory?scope=" (the list is memoryScope)
        case memoryDetail(String, version: Int? = nil) // "/memory/:memoryId?version="
        case memoryEdit(String, version: Int? = nil)   // "/memory/:memoryId/edit?version="
        case memoryHistory(String)     // "/memory/:memoryId/history"
        case memoryUsage(String)       // "/memory/:memoryId/usage"
        case memoryInference(String, runId: String) // "/memory/:memoryId/inference/:runId"
        case newMemory                 // "/memory/new"
        case agents                    // "/agents"
        case editAgent(Agent)          // "/agents/:graphId"
        case agentHistory(Agent)       // "/agents/:graphId/history"
        case newAgent                  // "/agents/new"
        case instructions              // "/instructions"
        case instructionDetail(String, version: Int? = nil) // "/instructions/:id?version="
        case instructionEdit(String?, version: Int? = nil)  // "/instructions/:id/edit", nil = "/instructions/new"
        case instructionHistory(String) // "/instructions/:id/history"
        case instructionUsage(String)   // "/instructions/:id/usage"
        case parts(PartScope)           // "/instructions/parts?scope=", "/instructions/parts/library"
        case partDetail(String?)        // "/instructions/parts/:partId", nil = a new part
        case partHistory(String)        // a part's versions
        case partFollowers(String)      // the instructions that use a part
        case settings(SettingsSection) // "/settings/:section"
        case privacyPolicy             // "/privacy-policy"
        case support                   // "/support"
    }

    @Published var route: Route = .chat
    /// The L1 Menu covers the current page. Signed out, the app launches on it as the landing page.
    @Published var isAppMenuOpen: Bool
    /// False until a page has been picked: signed out, the L1 Menu has no current page to mark.
    @Published var hasEnteredPage: Bool
    /// The current page's L2 Menu.
    @Published var isMobileMenuOpen = false {
        didSet { if !isMobileMenuOpen { l2MenuAppearsInPlace = false } }
    }
    /// Picked in the L1 Menu: the L2 Menu is already there as L1 slides away.
    private(set) var l2MenuAppearsInPlace = false
    @Published var isRightSidebarOpen = false
    /// Chat instruction picker (#19).
    @Published var showInstructionPicker = false
    /// Category picked in the Agents page's menu; a fresh visit starts on Conversation.
    @Published var agentsCategory: AgentCategory = .conversation
    /// The Agents page's ownership chips, shared with its menu.
    @Published var agentsOwnership = AgentOwnership.all
    /// Picked in the Agents menu: the page expands this card and scrolls to it.
    @Published var revealAgentId: String?
    /// The Memory page's list, picked in its L2 Menu; a memory opens in this list's context.
    @Published var memoryScope: MemoryScope = .profileCore

    /// Signed in, the app launches on a new chat; signed out, on the L1 Menu.
    init(signedIn: Bool = false) {
        isAppMenuOpen = !signedIn
        hasEnteredPage = signedIn
    }

    func navigate(_ route: Route) {
        if route == .agents { agentsCategory = .conversation }
        self.route = Self.allowed(route, paygo: PaygoStore.shared.isPaygo)
        hasEnteredPage = true
        isAppMenuOpen = false
        isMobileMenuOpen = false
        isRightSidebarOpen = false
    }

    /// Where `route` lands: a PAYGO customer adds no keys, so a BYOK page opens Settings home.
    static func allowed(_ route: Route, paygo: Bool) -> Route {
        if paygo, case .settings(let page) = route, SettingsNav.isByok(page) { return .settings(.account) }
        return route
    }

    /// An L1 Menu pick: the page's L2 Menu comes next. The page you're already on stays as it was.
    func openWithL2Menu(_ route: Route) {
        let fromL1Menu = isAppMenuOpen
        if route != self.route { navigate(route) }
        l2MenuAppearsInPlace = fromL1Menu
        hasEnteredPage = true
        isAppMenuOpen = false
        isMobileMenuOpen = true
    }

    /// Over a page (or its L2 Menu) the L1 Menu is a drawer three quarters wide beside a scrim;
    /// signed out it is the landing page and takes the whole screen.
    var l1MenuIsDrawer: Bool { hasEnteredPage }

    /// What the hamburger on a page opens: its L2 Menu, or the L1 Menu when it has none.
    var pageMenu: MenuLayer {
        switch route {
        case .chat, .memory, .memoryDetail, .memoryEdit, .memoryHistory, .memoryUsage, .memoryInference, .newMemory, .agents, .settings: return .l2
        case .instructions, .instructionDetail, .instructionEdit, .instructionHistory, .instructionUsage, .parts, .partDetail, .partHistory, .partFollowers: return .l2
        case .editAgent, .agentHistory, .newAgent, .privacyPolicy, .support: return .l1
        }
    }

    /// The instruction a part goes into from the Library or a part's page.
    enum PartTarget: Equatable {
        case instruction(String)
        /// The new instruction being written, not saved yet.
        case newInstruction
    }

    /// A part to put into an instruction when its page opens next.
    struct PartToAdd: Equatable {
        var target: PartTarget
        var part: PartResponse
        /// A Library part goes in pinned to the version adopted.
        var library: Bool
    }

    /// The instruction the Library was opened from (Browse the whole library): its rows offer Add to
    /// this instruction.
    @Published var addingPartTo: PartTarget?
    @Published var partToAdd: PartToAdd?

    /// A part is being picked for the instruction, or goes into it next.
    func isAwaited(instruction id: String) -> Bool { [addingPartTo, partToAdd?.target].contains(.instruction(id)) }

    /// Each New instruction is a sheet of its own, even from the one not saved yet.
    @Published private(set) var newInstructionSession = 0

    func startNewInstruction() {
        newInstructionSession += 1
        navigate(.instructionEdit(nil))
    }

    /// The page's own redirect (`/instructions` opens an instruction): the route changes, the menus
    /// stay as they are.
    func replace(_ route: Route) {
        self.route = route
    }

    func openPageMenu() {
        open(pageMenu)
    }

    func open(_ menu: MenuLayer) {
        switch menu {
        case .l1: isAppMenuOpen = true
        case .l2: isMobileMenuOpen = true
        }
    }

    /// The menu's nav items (NavbarMenu NAV_ITEMS): active = bold.
    var activeNavItem: String {
        switch route {
        case .chat: return "Chat"
        case .memory, .memoryDetail, .memoryEdit, .memoryHistory, .memoryUsage, .memoryInference, .newMemory: return "Memory"
        case .agents, .editAgent, .agentHistory, .newAgent: return "Agents"
        case .instructions, .instructionDetail, .instructionEdit, .instructionHistory, .instructionUsage, .parts, .partDetail, .partHistory, .partFollowers: return "Instructions"
        case .settings, .privacyPolicy, .support: return ""
        }
    }
}
