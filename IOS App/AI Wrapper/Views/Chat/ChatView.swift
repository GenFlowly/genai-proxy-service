import SwiftUI

/// The chat page below isNarrow: full-screen scrolling conversation with the transparent
/// MobileHeader floating above it (LandingPage + CenterSection + ConversationWidget).
struct ChatView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var ai: AIStore
    @EnvironmentObject var conversation: ConversationStore
    @EnvironmentObject var toasts: ToastCenter
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var history: HistoryStore

    @State private var showShare = false
    @State private var showPicker = false
    @State private var showOutline = false
    /// A turn the Outline asked to jump to.
    @State private var outlineTarget: String?
    /// The turn in view: the last one whose top passed 30% of the way down.
    @State private var viewedBlockId: String?
    /// Where each block starts in the scroll content; read while scrolling, so not @State.
    @State private var blockTops = BlockTops()
    /// Keeps the text being read in place when older turns come in above it.
    @State private var readingPlace = ReadingPlace()
    /// Which loaded turns are laid out; a page of older ones goes in one after the other.
    @State private var turnRows = TurnRows()
    /// Older turns that have come wait to be laid out. The ones before them aren't asked for yet.
    @State private var hasWaitingTurns = false
    /// The next page of older turns is due: the start of the loaded ones is near.
    @State private var isNearStart = false
    /// The load (`openLoad`) that has gone to its place. Until then the page is at the top, which
    /// must not count as asking for older turns.
    @State private var settledLoad: UUID?
    /// The load whose place is on the screen. Turns go in above it only then.
    @State private var landedLoad: UUID?
    /// Where the finger's drag of the conversation started; read while scrolling, so not @State.
    @State private var drag = ConversationDrag()
    /// The page's scrolling for the turns inside it; read while scrolling, so not @State.
    @State private var turnScroll = ConversationScroll()
    @ObservedObject private var catalog = ProviderCatalog.shared
    @State private var scrollViewHeight: CGFloat = 0
    /// Docked "Ask" pill (`.selectionAskDocked`): the selection and where it came from.
    @State private var askSelection: AskSelection?
    /// Blocks whose response already took the initial jump (ConversationBlock.hasScrolledRef).
    @State private var scrolledBlocks: Set<String> = []
    /// The turn sent from this screen: held at the top of the view while its answer generates
    /// below it (ConversationBlock's holdsTop).
    @State private var heldTurnId: String?
    @State private var viewportHeight: CGFloat = 0
    /// The conversation is taller than the screen, so its end can reach the home indicator.
    @State private var contentFillsViewport = false
    /// From the top of the page to the keyboard, or to the bottom edge while it is closed.
    @State private var screenHeight: CGFloat = 0
    /// The trailing editor stuck to the bottom of the page covers this much of it.
    @State private var trailingEditorHeight: CGFloat = 0
    /// The "Shared by" pill under the header covers this much more of the page's top.
    @State private var sharedByInset: CGFloat = 0
    @Environment(\.mobileHeaderInset) private var mobileHeaderInset

    /// The overlay header, and the pill under it, cover this much of the page's top.
    private var headerInset: CGFloat { mobileHeaderInset + sharedByInset }

    /// The turns before the loaded ones.
    private var olderTurns: Int { conversation.older?.turns ?? 0 }

    /// The turn in view, for the header's second line.
    private var headerTurn: HeaderTurn? {
        ChatOutline.headerTurn(blocks: conversation.blocks, olderTurns: olderTurns, viewedId: viewedBlockId)
    }

    /// Changes whenever the last block finishes or a conversation loads.
    private var trailingDraftKey: String {
        guard let last = conversation.blocks.last else { return "" }
        return "\(last.conversationBlockId)|\(last.status.rawValue)|\(last.isLoading)|\(conversation.conversationRole.rawValue)"
    }

    /// The last sent turn: the one generating, or the latest answered one.
    private var latestTurn: ConversationBlock? {
        conversation.blocks.last { $0.status == .resolved || $0.isLoading }
    }

    private var isFreshChat: Bool {
        conversation.blocks.count == 1 && conversation.blocks[0].status == .draft && conversation.blocks[0].responseMessages.isEmpty && !conversation.blocks[0].isLoading
    }


    var body: some View {
        ZStack(alignment: .top) {
            if let failure = conversation.openFailure {
                ChatOpenFailureView(failure: failure)
            } else if conversation.opensInMacApp {
                opensInMacAppNote
            } else if isFreshChat {
                VStack(spacing: 0) {
                    // Above the composer, never over it: the keyboard shrinks the page, not the composer
                    if let projectName = conversation.pendingProjectName(in: history.projects) {
                        NewChatProjectHint(name: projectName, pageHeight: screenHeight)
                    } else {
                        Spacer(minLength: 0)
                    }
                    ComposerView(blockId: conversation.blocks[0].conversationBlockId, isLastBlock: true)
                }
            } else {
                conversationScroll
            }

            ChatHeader(
                showShare: $showShare,
                turn: headerTurn,
                isOutlineOpen: showOutline,
                onOpenOutline: headerTurn == nil ? nil : { showOutline = true },
                onSharedByInset: { sharedByInset = $0 }
            )

            if conversation.isSeeking, !showOutline {
                OlderTurnsPill().padding(.top, headerInset + 2)
            }

            if showOutline {
                let items = ChatOutline.items(blocks: conversation.blocks, olderTurns: olderTurns, vendorName: catalog.displayName(for:))
                OutlineSheet(
                    items: items,
                    olderTurns: olderTurns,
                    currentId: ChatOutline.currentId(items: items, viewedId: viewedBlockId),
                    onSelect: { outlineTarget = $0 },
                    onClose: { showOutline = false }
                )
                .zIndex(2)
            }

            if let selection = askSelection {
                VStack {
                    Spacer()
                    askPill(selection)
                        .padding(.bottom, 148)
                }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { screenHeight = $0 }
        .environment(\.chatScreenHeight, screenHeight)
        .statusBarBand()
        // Under the keyboard too: the page can be drawn at its keyboard-up size after the keyboard
        // has gone (a screenshot does that), and nothing but the page's color may show there.
        .background { AppTheme.background.ignoresSafeArea() }
        .webModal(isPresented: $showPicker, title: L("conversation.instructionPicker.title"), maxWidth: 768, scrollsContent: false) {
            InstructionPickerModal(onClose: { showPicker = false }) { instruction in
                ai.selectedInstructionId = instruction.id
                ai.systemPrompt = instruction.instruction
                showPicker = false
            }
        }
        .webModal(isPresented: $showShare, title: L("common.shareModal.title")) {
            ShareModal(target: .conversation(conversation.conversationId), isOwner: conversation.conversationRole == .owner, onPeopleChange: {}, onClose: { showShare = false })
        }
        .onChange(of: router.showInstructionPicker) { _, open in
            if open {
                showPicker = true
                router.showInstructionPicker = false
            }
        }
        .animation(.easeOut(duration: 0.2), value: showOutline)
        .task(id: auth.customerId) { await loadSharedQueries() }
        .onChange(of: conversation.conversationId) { _, _ in askSelection = nil }
        .onChange(of: trailingDraftKey, initial: true) { _, _ in conversation.ensureTrailingDraft() }
    }

    /// `useDefaultsPrefetch` + the AI widget's query: warm what the page reads.
    private func loadSharedQueries() async {
        guard auth.isAuthenticated else { return }
        let vendors = auth.aiVendorAPIKeyStatusList.filter(\.isValid).map { AIVendor(rawValue: $0.aiVendor) }
        await ai.fetchModels(vendors: vendors)
        await ai.fetchAgents(version: auth.cacheVersions?["agents"])
    }

    /// A build conversation in place of itself: no messages and no composer.
    private var opensInMacAppNote: some View {
        Text(serverMessageText(ConversationStore.opensInMacAppNote))
            .webText(15, lineHeight: 22.5)
            .foregroundStyle(AppTheme.textMuted)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("conversation-opens-in-mac-app")
    }

    /// A browser's viewport ends above the home indicator. Here the conversation's end stops
    /// there, so the response's surface carries on behind the indicator instead of the page's.
    private var homeIndicatorBand: some View {
        let endsInResponse = conversation.blocks.last?.responseMessages.isEmpty == false
        return Color.clear
            .frame(height: 0)
            .background((endsInResponse && contentFillsViewport ? AppTheme.surface : AppTheme.background).ignoresSafeArea(.container, edges: .bottom))
    }

    private var conversationScroll: some View {
        let _ = turnRows.update(conversation.blocks.map(\.conversationBlockId))
        let turnStates = TurnStates(conversation)
        return ScrollViewReader { proxy in
            ScrollView {
                // Not a LazyVStack: it estimates the height of rows it hasn't built from the tall
                // responses around them, and the estimate can change by tens of thousands of points
                // on any update. Scrolling to a row could land past the page's end with nothing to
                // draw, and the first drag could swap the screen for a different response.
                VStack(spacing: 0) {
                    if conversation.older != nil { OlderTurnsLoader() }
                    ForEach(conversation.blocks) { block in
                        let blockId = block.conversationBlockId
                        TurnRow(
                            block: block,
                            state: turnStates.state(of: block),
                            conversation: conversation,
                            row: turnRows.row(blockId),
                            minHeight: blockId == heldTurnId && blockId == latestTurn?.conversationBlockId ? heldTurnReserve : nil,
                            onSelectionChange: { askSelection = $0 },
                            onTrailingEditorHeight: { trailingEditorHeight = $0 },
                            onTop: { top in
                                blockTops.values[blockId] = top
                                readingPlace.moved(blockId, to: top)
                            }
                        )
                        .equatable()
                    }
                    Color.clear.frame(height: 0).id("conversation-end")
                }
                .coordinateSpace(.named(Self.contentSpace))
                .background(ScrollViewReporter { readingPlace.scrollView = $0 })
                .environment(\.conversationScroll, turnScroll)
                .environment(\.readingPlace, readingPlace)
                .environment(\.longTexts, turnRows.longTexts)
                .environment(\.trailingEditorHeight, trailingEditorHeight)
                .environment(\.conversationTopInset, headerInset)
            }
            .contentMargins(.top, headerInset, for: .scrollContent)
            .scrollDismissesKeyboard(.interactively)
            // Dragging the conversation back up puts the draft editor away, as on the web
            .onScrollPhaseChange { _, phase, context in
                drag.startOffset = phase == .interacting ? context.geometry.contentOffset.y : nil
                turnScroll.isUserScrolling = phase == .interacting || phase == .decelerating
                if phase == .interacting {
                    readingPlace.cancelJump()
                    conversation.stopSeeking()
                }
                readingPlace.isAnimating = phase == .animating
            }
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y + $0.contentInsets.top } action: { _, top in
                readingPlace.scrolled(to: top)
            }
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentOffset.y + geometry.contentInsets.top < geometry.containerSize.height * Self.olderTurnsLead
            } action: { _, near in
                isNearStart = near
            }
            .onChange(of: olderTurnsRequest, initial: true) { _, cursor in
                guard cursor != nil else { return }
                // Unstructured: scrolling away must not cancel a request that's already out. By the
                // time it runs, another chat can be on screen, or the page that brought this cursor
                // has been laid out and the start is far away again.
                Task {
                    guard settledLoad == conversation.openLoad, !turnRows.isWaiting, readingPlace.isNearStart(within: viewportHeight * Self.olderTurnsLead) else { return }
                    await conversation.loadOlderTurns()
                }
            }
            .onChange(of: conversation.openLoad, initial: true) { _, _ in
                readingPlace.isHeld = conversation.older != nil || turnRows.isWaiting
            }
            .onChange(of: conversation.blocks.map(\.conversationBlockId)) { _, ids in
                let turns = Set(ids)
                blockTops.values = blockTops.values.filter { turns.contains($0.key) }
                readingPlace.keep(turns.union(ids.map(ConversationBlockView.responseAnchor)))
            }
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y } action: { _, offset in
                guard let start = drag.startOffset, start - offset >= Self.scrollBackUpDistance else { return }
                drag.startOffset = nil
                conversation.putAwayDraftRequest += 1
            }
            .background(alignment: .bottom) { homeIndicatorBand }
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentSize.height + geometry.contentInsets.top + geometry.contentInsets.bottom >= geometry.containerSize.height
            } action: { _, fills in
                contentFillsViewport = fills
            }
            #if DEBUG
            .modifier(DebugConversationScroll())
            #endif
            .onScrollGeometryChange(for: CGFloat.self) { $0.containerSize.height } action: { _, height in
                viewportHeight = height
            }
            .onScrollGeometryChange(for: String?.self) { geometry in
                viewedBlock(at: geometry.contentOffset.y, height: geometry.containerSize.height)
            } action: { _, id in
                viewedBlockId = id
            }
            .onChange(of: outlineTarget) { _, target in
                guard let target else { return }
                outlineTarget = nil
                let isLaidOut = blockTops.values[target] != nil
                turnRows.layOutNow(target)
                DispatchQueue.main.asyncAfter(deadline: .now() + (isLaidOut ? 0 : 0.2)) { go(to: Self.turnAnchor(target), proxy) }
            }
            .onAppear {
                turnRows.reading = { [readingPlace] in readingPlace.markedTurn }
                // A turn that goes in on the way moves the one the page is going to.
                turnRows.isPaused = { [readingPlace] in readingPlace.isJumping || landedLoad != conversation.openLoad }
                turnRows.onWaiting = {
                    hasWaitingTurns = $0
                    readingPlace.isHeld = $0 || conversation.older != nil
                }
                // Turning the device gives the page its new size before the turns have their new places.
                readingPlace.onSettled = {
                    guard let offset = readingPlace.scrollView?.contentOffset.y else { return }
                    let id = viewedBlock(at: offset, height: viewportHeight)
                    if id != viewedBlockId { viewedBlockId = id }
                }
                // Out of the geometry callbacks that ask for it, and after the turn has laid out
                turnScroll.scrollTo = { id, anchor, animated in
                    DispatchQueue.main.async {
                        if animated {
                            withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(id, anchor: anchor) }
                        } else {
                            proxy.scrollTo(id, anchor: anchor)
                        }
                    }
                }
            }
            .onChange(of: latestTurn?.isLoading == true) { _, loading in
                if loading { turnScroll.isFollowPaused = false }
            }
            .onChange(of: conversation.revealMessageId) { _, _ in reveal(proxy) }
            .onChange(of: conversation.focusDraftRequest) { _, _ in
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
                    withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo("conversation-end", anchor: .bottom) }
                }
            }
            // A response appearing for the first time takes the view to it once: a finished one
            // (conversation opened) lands straight on the response, a generating one (just sent)
            // puts its prompt at the top of the view. From there the view follows the agent's
            // thinking (ResponseCardView), not the answer: that grows down from the response's top.
            .onChange(of: landing, initial: true) { old, now in
                defer { reveal(proxy) }
                if old.chat != now.chat { scrolledBlocks = [] }
                let fresh = now.fresh(seen: scrolledBlocks)
                scrolledBlocks.formUnion(now.ids)
                guard let target = fresh.last else {
                    settledLoad = now.load
                    landedLoad = now.load
                    return
                }
                let isGenerating = latestTurn?.isLoading == true
                if isGenerating { heldTurnId = target }
                whenPageIsFilled(for: now.load) {
                    if isGenerating {
                        go(to: Self.turnAnchor(target), proxy)
                    } else {
                        proxy.scrollTo(ConversationBlockView.responseAnchor(target), anchor: .top)
                    }
                    // Once the scrolling is on the screen.
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { landedLoad = now.load }
                    // After the scrolling, a cited reply's too: counted from here and not from the
                    // opening, because a long chat can take that long to lay out.
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { settledLoad = now.load }
                }
            }
        }
    }

    /// Runs `land` after the next layout, once the turns laid out fill the page or there are no more.
    private func whenPageIsFilled(for load: UUID, _ land: @escaping () -> Void) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            guard load == conversation.openLoad else { return }
            guard turnRows.isWaiting, !readingPlace.fillsPage else { return land() }
            turnRows.layOutMore()
            whenPageIsFilled(for: load, land)
        }
    }

    private func viewedBlock(at offset: CGFloat, height: CGFloat) -> String? {
        ChatOutline.viewedBlockId(blockTops: blockTops.values.map { (id: $0.key, top: $0.value) }, scrollOffset: offset, viewportHeight: height)
    }

    private var landing: ChatLanding {
        ChatLanding(chat: conversation.openedChat, load: conversation.openLoad, ids: conversation.blocks.filter { !$0.responseMessages.isEmpty }.map(\.conversationBlockId))
    }

    /// The cursor of the older page that is due now.
    private var olderTurnsRequest: String? {
        isNearStart && !hasWaitingTurns && settledLoad == conversation.openLoad ? conversation.older?.cursor : nil
    }

    /// A cited reply opened from a source: once its turn is on screen the view goes to it, after
    /// the landing on the latest response.
    private func reveal(_ proxy: ScrollViewProxy) {
        guard let messageId = conversation.revealMessageId, let blockId = conversation.blockId(holding: messageId) else { return }
        conversation.revealMessageId = nil
        turnRows.layOutNow(blockId)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { go(to: Self.turnAnchor(blockId), proxy) }
    }

    /// Takes the page to a turn.
    private func go(to anchor: String, _ proxy: ScrollViewProxy) {
        let jump = readingPlace.startJump { proxy.scrollTo(anchor, anchor: .top) }
        withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(anchor, anchor: .top) }
        // A page that is there already doesn't animate.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { readingPlace.endJump(jump) }
    }

    /// The held turn keeps a view of height from its top edge (the turn anchor's 80pt margin) to
    /// the trailing editor, so it reaches the top however short its answer is.
    private var heldTurnReserve: CGFloat {
        max(0, viewportHeight - 80 - trailingEditorHeight)
    }

    static let contentSpace = "chat-content"
    /// How many screens of loaded turns are left above the page when the ones before them are asked for.
    static let olderTurnsLead: CGFloat = 2
    /// How far a finger drags the conversation down before it counts as scrolling back up.
    static let scrollBackUpDistance: CGFloat = 24
    static func turnAnchor(_ blockId: String) -> String { "turn-\(blockId)" }

    /// Touch selection: the pill docks above the idle follow-up editor stuck to the bottom of
    /// the page because the OS selection callout draws over the page wherever the selection sits.
    private func askPill(_ selection: AskSelection) -> some View {
        Button {
            conversation.ask(selectedText: selection.text, fromBlock: selection.blockId, message: selection.message)
            askSelection = nil
        } label: {
            HStack(spacing: 8) {
                WebIcon(name: "send-icon", size: 15, color: AppTheme.textOnPrimary)
                Text(L("common.textContainer.askSelection")).webText(16.8, 600)
            }
            .foregroundStyle(AppTheme.textOnPrimary)
            .padding(.horizontal, 19.2)
            .padding(.vertical, 9.6)
            .background(AppTheme.primaryFill)
            .clipShape(Capsule())
            .shadow(color: .black.opacity(0.3), radius: 6, y: 4)
        }
        .buttonStyle(WebPressStyle())
    }
}

/// One turn on the page. It is the same view while its turn is the same: the page is evaluated
/// again for every turn that scrolls by, and evaluating all the loaded ones with it takes longer
/// than a frame. What its closures reach stays the same too.
private struct TurnRow: View, Equatable {
    let block: ConversationBlock
    let state: TurnState
    let conversation: ConversationStore
    let row: TurnRows.Row
    let minHeight: CGFloat?
    let onSelectionChange: (AskSelection?) -> Void
    let onTrailingEditorHeight: (CGFloat) -> Void
    /// Told where the turn starts in the content, whenever that changes.
    let onTop: (CGFloat) -> Void
    @Environment(\.displayScale) private var displayScale

    static func == (lhs: TurnRow, rhs: TurnRow) -> Bool {
        lhs.block == rhs.block && lhs.state == rhs.state && lhs.conversation === rhs.conversation && lhs.row === rhs.row && lhs.minHeight == rhs.minHeight
    }

    var body: some View {
        let blockId = block.conversationBlockId
        if row.isLaidOut {
            WholePixelHeight(displayScale: displayScale) {
                ConversationBlockView(block: block, state: state, conversation: conversation, onSelectionChange: onSelectionChange, onTrailingEditorHeight: onTrailingEditorHeight)
                    .frame(minHeight: minHeight, alignment: .top)
                    .id(blockId)
                    // The web's 5rem scroll margin: an Outline jump lands the turn this far
                    // below the top of the page, clear of the overlay header.
                    .overlay(alignment: .top) {
                        Color.clear.frame(height: 1).offset(y: mobileHeaderHeight - 80).id(ChatView.turnAnchor(blockId)).allowsHitTesting(false)
                    }
            }
            // Moved as one: `webText` is drawn again whenever its own position changes, and
            // every turn moves when one goes in above it.
            .geometryGroup()
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(ChatView.contentSpace)).minY } action: { onTop($0) }
        }
    }
}

/// Where each block starts in the scroll content, kept out of SwiftUI's change tracking so
/// scrolling doesn't redraw the page.
final class BlockTops {
    var values: [String: CGFloat] = [:]
}

final class ConversationDrag {
    var startOffset: CGFloat?
}

/// The chat page's scrolling, for the turns inside it (ConversationBlock's follow and
/// Response's vendor switch on the web).
final class ConversationScroll {
    /// The finger is on the conversation, or it is still gliding from a flick.
    var isUserScrolling = false
    /// The user moved a live activity panel's end out of view: the page stops following it
    /// until the end is back in view.
    var isFollowPaused = false
    var scrollTo: (_ id: String, _ anchor: UnitPoint, _ animated: Bool) -> Void = { _, _, _ in }

    /// While the agent thinks, the page keeps the end of its activity panel in view.
    /// `overflow`: how far below the bottom of the page the panel's end anchor sits.
    func follow(_ anchor: String, overflow: CGFloat) {
        if overflow <= 0.5 {
            isFollowPaused = false
        } else if isUserScrolling {
            isFollowPaused = true
        } else if !isFollowPaused {
            scrollTo(anchor, .bottom, false)
        }
    }
}

/// A point `lift` below the view it is laid over: scrolling to it with `.bottom` puts that
/// view's bottom edge `lift` above the bottom of the page.
struct LiftedBottomAnchor: View {
    let id: String
    let lift: CGFloat
    /// Told how far below the bottom of the page the point sits, whenever that changes.
    var onOverflow: ((CGFloat) -> Void)?

    var body: some View {
        Color.clear.frame(height: 0)
            .overlay(alignment: .top) {
                VStack(spacing: 0) {
                    Color.clear.frame(height: lift)
                    if let onOverflow {
                        Color.clear.frame(height: 1).id(id)
                            .onGeometryChange(for: CGFloat.self) { proxy in
                                guard let viewport = proxy.bounds(of: .scrollView(axis: .vertical))?.height else { return 0 }
                                return proxy.frame(in: .scrollView(axis: .vertical)).maxY - viewport
                            } action: { onOverflow($0) }
                    } else {
                        Color.clear.frame(height: 1).id(id)
                    }
                }
                .allowsHitTesting(false)
            }
    }
}

struct AskSelection {
    let text: String
    let blockId: String
    let message: Message
}

/// ConversationHeader below isNarrow: the title over the turn in view (the pill opens the
/// Outline) and the New Chat / Share / AI Settings kebab; the hamburger opens the Chats and
/// Projects menu. The instruction is picked on the editor's chip.
struct ChatHeader: View {
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var conversation: ConversationStore
    @EnvironmentObject var history: HistoryStore
    @Binding var showShare: Bool
    /// The turn in view; nil while there are no turns yet.
    var turn: HeaderTurn?
    var isOutlineOpen = false
    /// Opens the Outline; nil while there are no turns yet.
    var onOpenOutline: (() -> Void)?
    /// Told how far below the header the "Shared by" pill reaches, and 0 when it goes.
    var onSharedByInset: (CGFloat) -> Void = { _ in }
    @Environment(\.mobileHeaderInset) private var mobileHeaderInset
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @StateObject private var moderation = SharedItemModeration()

    /// The open conversation, when someone else owns it.
    private var sharedItem: SharedItem? {
        guard !conversation.conversationId.isEmpty, conversation.conversationRole != .owner else { return nil }
        return .conversation(conversation.conversationId)
    }

    /// Room kept between the "Shared by" pill and the conversation below it.
    static let sharedByGap: CGFloat = 6

    private var sharedByLabel: String? {
        moderation.owner.map {
            L("moderation.sharedByRole", [
                "name": $0.label,
                "role": L(conversation.conversationRole == .view ? "moderation.roleView" : "moderation.roleEdit"),
            ])
        }
    }

    private var displayTitle: String {
        if let failure = conversation.openFailure {
            let known = (history.items + history.pinned).first { $0.conversationId == failure.conversationId }?.title
            return known ?? L("conversation.conversationHeader.untitledConversation")
        }
        return conversation.conversationId.isEmpty
            ? L("conversation.conversationHeader.newChat")
            : (conversation.conversationTitle ?? L("conversation.conversationHeader.untitledConversation"))
    }

    private var showShareItem: Bool {
        auth.canShare && !conversation.conversationId.isEmpty && conversation.conversationRole != .view
    }

    private var menuItems: [MobileHeaderMenuItem] {
        var items = [MobileHeaderMenuItem(label: L("conversation.conversationHeader.newChat")) { conversation.resetConversation() }]
        if showShareItem {
            items.append(MobileHeaderMenuItem(label: L("conversation.conversationHeader.share")) { showShare = true })
        }
        items.append(MobileHeaderMenuItem(label: L("layout.mobileFullPageModal.aiSettings")) { router.isRightSidebarOpen = true })
        return items + moderation.menuItems
    }

    var body: some View {
        ZStack(alignment: .top) {
            if let sharedByLabel {
                let pill = WrappingPillShape(wraps: dynamicTypeSize.isLargerThanDefault)
                Text(sharedByLabel)
                    .webText(13)
                    .foregroundStyle(AppTheme.textPrimary)
                    .webLineLimit(1)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 5)
                    .background(AppTheme.primarySubtle)
                    .clipShape(pill)
                    .overlay(pill.strokeBorder(AppTheme.border, lineWidth: 1))
                    .contentShape(.accessibility, pill)
                    // Wrapped by larger text, it would otherwise run from edge to edge.
                    .padding(.horizontal, dynamicTypeSize.isLargerThanDefault ? 12 : 0)
                    .padding(.top, mobileHeaderInset + 2)
                    .allowsHitTesting(false)
                    .accessibilityIdentifier("shared-by")
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                        onSharedByInset(height - mobileHeaderInset + Self.sharedByGap)
                    }
                    .onDisappear { onSharedByInset(0) }
            }
            header
        }
        .task(id: sharedItem) { await moderation.load(item: sharedItem, auth: auth) }
        .sharedItemModerationDialogs(moderation) { conversation.resetConversation() }
    }

    @ViewBuilder
    private var header: some View {
        if let turn {
            MobileHeader(
                title: displayTitle,
                menuItems: menuItems,
                onPillClick: onOpenOutline,
                pillActionLabel: L("conversation.outline.openFor", ["title": displayTitle]),
                pillExpanded: isOutlineOpen,
                onMenuClick: { router.isMobileMenuOpen = true }
            ) {
                TurnCrumb(turn: turn)
            }
        } else if let projectName = conversation.pendingProjectName(in: history.projects) {
            MobileHeader(title: displayTitle, menuItems: menuItems, onMenuClick: { router.isMobileMenuOpen = true }) {
                HStack(spacing: 4) {
                    WebIcon(name: "folder", size: 12, color: AppTheme.textMuted)
                    WebTruncatedLine(L("conversation.conversationHeader.inProject", ["name": projectName]))
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("mobile-header-project")
            }
        } else {
            MobileHeader(title: displayTitle, menuItems: menuItems, onMenuClick: { router.isMobileMenuOpen = true })
        }
    }
}

/// Where the header's turn line is: the turn in view and its place in the whole chat.
struct HeaderTurn: Equatable {
    let number: Int
    let prompt: String
    let count: Int
}

/// The header's second line in a conversation, as the desktop sub-bar shows the turn in view:
/// its Q-badge and prompt, then where it is among the turns. The prompt gives way first.
struct TurnCrumb: View {
    let turn: HeaderTurn
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        HStack(spacing: 5) {
            Text("Q\(turn.number)")
                .webText(10.5, 700)
                .foregroundStyle(AppTheme.textOnPrimary)
                .padding(.horizontal, 5)
                .frame(minHeight: 16)
                .background(AppTheme.primaryFill)
                .clipShape(Capsule())
                .contentShape(.accessibility, Capsule())
                .fixedSize()
            // Larger text leaves the prompt out: a prompt can run to pages, and wrapped whole in
            // the floating header it would cover the conversation. The turn's prompt is on the
            // page, and every prompt is in the Outline the pill opens. The pill is one button that
            // VoiceOver reads by its own label, so the prompt here is only its picture.
            if !dynamicTypeSize.isLargerThanDefault {
                WebTruncatedLine(turn.prompt)
                    .webText(12)
                    .webTextAccessibilityFrame()
                    .layoutPriority(-1)
                    .accessibilityDecoration()
            }
            Text("\(turn.number) / \(turn.count)")
                .webText(12)
                .foregroundStyle(AppTheme.textMuted)
                .webTextAccessibilityFrame()
                .fixedSize()
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("mobile-header-turn")
    }
}

// MARK: - Conversation block (Request → Response)

/// How often SwiftUI evaluated the views of each turn, for the tests that keep it low. Counts nothing in a release.
enum TurnEvaluations {
    #if DEBUG
    static var counts: [String: Int] = [:]
    #endif

    static func count(_ blockId: String) {
        #if DEBUG
        counts[blockId, default: 0] += 1
        #endif
    }
}

struct ConversationBlockView: View {
    @Environment(\.readingPlace) private var readingPlace
    let block: ConversationBlock
    let state: TurnState
    /// For what the person does; what shows comes from `state`.
    let conversation: ConversationStore
    let onSelectionChange: (AskSelection?) -> Void
    var onTrailingEditorHeight: (CGFloat) -> Void = { _ in }

    private static let responsePrefix = "response-start-"
    static func responseAnchor(_ blockId: String) -> String { responsePrefix + blockId }
    static func blockId(ofAnchor id: String) -> String { id.hasPrefix(responsePrefix) ? String(id.dropFirst(responsePrefix.count)) : id }

    var body: some View {
        let _ = TurnEvaluations.count(block.conversationBlockId)
        VStack(spacing: 0) {
            if block.status == .resolved || block.isLoading {
                ResolvedRequestView(block: block)
            } else {
                let isLastBlock = state.isLast
                // A paused run's request takes the composer's place until it's answered or the
                // run is stopped; then the composer comes back.
                Group {
                    if isLastBlock, let pending = state.frontRequest {
                        RunRequestDockView(
                            request: pending.request,
                            source: pending.source,
                            onAnswer: { await conversation.submitRunAnswer(messageId: pending.messageId, answer: $0) },
                            onStop: { conversation.stopRun(messageId: pending.messageId) }
                        )
                        // Two models' runs can wait on the same step and round: the identity
                        // names the message too, so each request gets a fresh dock.
                        .id("\(pending.messageId):\(pending.request.requestId ?? "")")
                    } else {
                        ComposerView(blockId: block.conversationBlockId, isLastBlock: isLastBlock)
                    }
                }
                .modifier(StickyViewportBottom(isActive: isLastBlock))
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                    if isLastBlock { onTrailingEditorHeight(height) }
                }
            }

            if block.status == .resolved || !block.responseMessages.isEmpty {
                ResponseGroupView(block: block, state: state, conversation: conversation, onSelectionChange: onSelectionChange)
                    // Scrolling to an id stops at the content margin, so this lands the
                    // response's top edge, vendor buttons and all, just below the overlay header.
                    .overlay(alignment: .top) {
                        let anchor = Self.responseAnchor(block.conversationBlockId)
                        Color.clear.frame(height: 1).id(anchor).allowsHitTesting(false)
                            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(ChatView.contentSpace)).minY } action: { top in
                                readingPlace?.moved(anchor, to: top)
                            }
                    }
            }

            // A viewer has no composer for a request to take the place of: it reads who the run
            // waits for under the last turn.
            if state.role == .view, state.isLast, let pending = state.frontRequest {
                RunRequestDockView(request: pending.request, canAnswer: false,
                                   answererName: block.sender?.name, onAnswer: { _ in false })
                    .padding(.top, 12)
            }
        }
    }
}

/// The trailing editor's `position: sticky; bottom: 0` against the whole conversation: held on
/// the bottom of the viewport, lifted over the turns scrolled behind it while its place at the
/// conversation's end is below the viewport, and lowered when the conversation ends above it (a
/// short conversation, or an offset left past the end when the content shrank). The viewport
/// ends above the home indicator, so the page's color runs on under the indicator.
private struct StickyViewportBottom: ViewModifier {
    let isActive: Bool

    func body(content: Content) -> some View {
        if isActive {
            content
                .background(alignment: .bottom) {
                    // Reaches 1pt up behind the editor: at a fractional offset, two edges that only
                    // meet leave a row of the turns behind showing through.
                    AppTheme.background.frame(height: 41).offset(y: 40)
                }
                .visualEffect { view, proxy in
                    let frame = proxy.frame(in: .scrollView(axis: .vertical))
                    guard let viewport = proxy.bounds(of: .scrollView(axis: .vertical))?.height else { return view.offset(y: 0) }
                    return view.offset(y: viewport - frame.maxY)
                }
        } else {
            content
        }
    }
}

// MARK: - Resolved request (Request.module.scss .resolvedRequestContainer)

struct ResolvedRequestView: View {
    @EnvironmentObject var auth: AuthStore
    let block: ConversationBlock

    /// A shared conversation shows who sent each message, never the viewer's identity.
    private var displayName: String {
        if let sender = block.sender { return sender.name ?? "" }
        return auth.customerName ?? ""
    }

    private var displayPicture: String? {
        if let sender = block.sender { return sender.picture }
        return auth.customerPicture
    }

    /// The phone boards' prompt: on the page, 8pt in from the screen's edges and 16pt below the
    /// header or the turn above, one header row with the copy icon on the right.
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ZStack(alignment: .trailing) {
                UserBrandName(name: displayName, picture: displayPicture)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.trailing, 40)
                CopyToClipboardButton(content: block.prompt, accessibilityLabel: L("common.textContainer.copyPrompt"), style: .turn)
            }
            .webFrame(height: 32)
            .padding(.bottom, 8)

            ReaderFriendlyMarkdownView(text: block.prompt, options: .init(capitalizeFirstLetter: true, tightFirstHeading: false, turnTextSize: 17))

            if !block.attachments.isEmpty {
                ResolvedAttachmentThumbnails(attachments: block.attachments)
            }

            if let sentAt = block.sentAt {
                Text(ServerDate.dateTime(sentAt))
                    .webText(12, lineHeight: 16.8)
                    .foregroundStyle(AppTheme.textMuted)
                    .webTextAccessibilityFrame()
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .padding(.top, 6)
            }
        }
        .padding(.top, 16)
        .padding(.horizontal, ReaderFriendlyMarkdownView.readingInset)
        .frame(maxWidth: .infinity)
    }
}

extension EnvironmentValues {
    /// The chat page's height down to the keyboard, or to the bottom edge while it is closed: the
    /// room the composer grows into.
    @Entry var chatScreenHeight: CGFloat = 0
    /// How much of the page's bottom the trailing editor stuck there covers.
    @Entry var trailingEditorHeight: CGFloat = 0
    /// How much of the page's top the overlay header (and a "Shared by" pill under it) covers.
    @Entry var conversationTopInset: CGFloat = mobileHeaderHeight
    @Entry var conversationScroll: ConversationScroll?
    @Entry var readingPlace: ReadingPlace?
}

/// NewChatProjectHint.tsx: what happens to the first message of a chat opened from a project's
/// plus, in the room between the header and the composer. Too little room hides it.
struct NewChatProjectHint: View {
    let name: String
    /// The whole page's height, down to the keyboard while it is open.
    let pageHeight: CGFloat
    @Environment(\.mobileHeaderInset) private var headerInset

    var body: some View {
        NewChatHintLayout(pageHeight: pageHeight, headerInset: headerInset) {
            ViewThatFits(in: .vertical) {
                Text(L("conversation.conversationHeader.newChatInProjectHint", ["name": name]))
                    .webText(15, lineHeight: 22.5)
                    .foregroundStyle(AppTheme.textMuted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                    .accessibilityIdentifier("new-chat-project-hint")
                Color.clear.frame(width: 0, height: 0)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .allowsHitTesting(false)
    }
}

/// Fills the room above the composer, which starts at the top of the page. The hint sits where
/// the web's `top: 50%; translateY(-60%)` puts it, a little above the page's middle; when that
/// would reach under the header or into the composer, it centres in the room below the header.
struct NewChatHintLayout: Layout {
    var pageHeight: CGFloat
    var headerInset: CGFloat = mobileHeaderHeight

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        proposal.replacingUnspecifiedDimensions()
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let hint = subviews.first else { return }
        let room = ProposedViewSize(width: bounds.width, height: max(0, bounds.height - headerInset))
        let height = hint.sizeThatFits(room).height
        let midY = Self.midY(
            pageMiddle: bounds.minY + pageHeight / 2,
            top: bounds.minY + headerInset,
            bottom: bounds.maxY,
            hintHeight: height
        )
        hint.place(at: CGPoint(x: bounds.midX, y: midY), anchor: .center, proposal: room)
    }

    static func midY(pageMiddle: CGFloat, top: CGFloat, bottom: CGFloat, hintHeight: CGFloat) -> CGFloat {
        let webMidY = pageMiddle - hintHeight * 0.1
        if webMidY - hintHeight / 2 >= top, webMidY + hintHeight / 2 <= bottom { return webMidY }
        return (top + bottom) / 2
    }
}

/// A capsule around one line of text. Text larger than the default size can wrap onto more lines,
/// and a capsule's round ends would then cut into them, so its corners stop at `cornerRadius`.
struct WrappingPillShape: InsettableShape {
    let wraps: Bool
    var cornerRadius: CGFloat = 14
    private var inset: CGFloat = 0

    init(wraps: Bool) {
        self.wraps = wraps
    }

    func path(in rect: CGRect) -> Path {
        let box = rect.insetBy(dx: inset, dy: inset)
        return wraps ? RoundedRectangle(cornerRadius: max(0, cornerRadius - inset)).path(in: box) : Capsule().path(in: box)
    }

    func inset(by amount: CGFloat) -> WrappingPillShape {
        var shape = self
        shape.inset += amount
        return shape
    }
}
