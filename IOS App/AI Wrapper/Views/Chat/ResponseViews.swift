import QuickLook
import SwiftUI

/// Response.tsx: the vendor toggle plus one card per selected vendor (two side by side
/// when the conversation is ≥900pt wide, one on phones).
struct ResponseGroupView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var conversation: ConversationStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.conversationScroll) private var conversationScroll
    @Environment(\.trailingEditorHeight) private var trailingEditorHeight
    @Environment(\.conversationTopInset) private var topInset
    let block: ConversationBlock
    let onSelectionChange: (AskSelection?) -> Void

    @State private var swipe = ResponseSwipeModel()
    /// In the middle half of the screen: a tall response still counts, and a block at the
    /// far edge doesn't use up the one hint.
    @State private var isInReadingZone = false
    /// The responses' top is above the overlay header's bottom edge.
    @State private var startsAboveView = false
    /// The responses end in the top quarter of the page's visible part, or above it.
    @State private var endsHigh = false
    /// The responses fit in the page between the overlay header and the trailing editor.
    @State private var fitsInView = false
    /// The messages whose agent is thinking.
    @State private var thinkingMessages: Set<String> = []
    @State private var width: CGFloat = 0
    /// Each vendor is auto-selected at most once, or toggles would be undone mid-stream.
    @State private var autoSelected: Set<String> = []
    /// What this turn added to memory: one state for every vendor's card.
    @State private var learnedMemory = TurnLearnedMemory()

    private var maxVendors: Int { width >= 900 ? 2 : 1 }

    /// A refusal has no text and no error but must still render: its stop reason is the
    /// only thing explaining the empty answer.
    private var visibleMessages: [Message] {
        block.responseMessages.filter { !$0.text.isEmpty || $0.isLoading || $0.error != nil || $0.stopReason != nil }
    }

    /// Failover priority (1 = primary) orders responses; unprioritized vendors keep
    /// arrival order after them.
    private func priority(_ vendor: String) -> Int {
        auth.aiVendorAPIKeyStatusList.first { $0.aiVendor == vendor }?.priority ?? Int.max
    }

    private var availableVendors: [String] {
        var seen = Set<String>()
        let vendors = visibleMessages.compactMap { message -> String? in
            seen.insert(message.aiVendor.rawValue).inserted ? message.aiVendor.rawValue : nil
        }
        return vendors.enumerated().sorted { a, b in
            let pa = priority(a.element), pb = priority(b.element)
            return pa == pb ? a.offset < b.offset : pa < pb
        }.map(\.element)
    }

    private var effectiveSelected: [String] {
        let raw = conversation.getVendorSelection(for: block.conversationBlockId)
        let selection = raw.isEmpty ? availableVendors : raw
        let sorted = selection.enumerated().sorted { a, b in
            let pa = priority(a.element), pb = priority(b.element)
            return pa == pb ? a.offset < b.offset : pa < pb
        }.map(\.element)
        return Array(sorted.prefix(maxVendors))
    }

    /// Latest visible message per selected vendor.
    private var filteredMessages: [Message] {
        let selected = effectiveSelected
        var byVendor: [String: Message] = [:]
        for message in visibleMessages where selected.contains(message.aiVendor.rawValue) {
            byVendor[message.aiVendor.rawValue] = message
        }
        return byVendor.values.sorted { priority($0.aiVendor.rawValue) < priority($1.aiVendor.rawValue) }
    }

    private var isLastResponseBlock: Bool {
        conversation.lastResponseBlockId == block.conversationBlockId
    }

    var body: some View {
        VStack(spacing: 0) {
            if visibleMessages.isEmpty {
                Text(L("conversation.response.noResponsesGenerated"))
                    .webText(16)
                    .italic()
                    .foregroundStyle(AppTheme.textPrimary)
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                if availableVendors.count > 1 { vendorToggle }
                let layout = isPaged ? AnyLayout(ResponsePagerLayout()) : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
                layout {
                    let vendors = availableVendors
                    ForEach(pagerMessages) { message in
                        let isNeighbor = message.aiVendor.rawValue == swipe.neighbor?.vendor
                        ResponseCardView(
                            block: block,
                            message: message,
                            isLastResponseBlock: isLastResponseBlock,
                            learnedMemory: showsMemory(for: message) ? learnedMemory : nil,
                            onSelectionChange: onSelectionChange,
                            swipe: swipe,
                            isSwipeNeighbor: isNeighbor,
                            onThinkingChange: { thinkingChanged(message.messageId, $0) }
                        )
                        .overlay(alignment: .top) {
                            ResponseSwipeLabel(
                                model: swipe,
                                isNeighbor: isNeighbor,
                                vendor: message.aiVendor,
                                modelName: message.model,
                                position: vendors.firstIndex(of: message.aiVendor.rawValue) ?? 0,
                                total: vendors.count
                            )
                        }
                        .modifier(ResponseSwipeOffset(model: swipe, isNeighbor: isNeighbor))
                        .allowsHitTesting(!isNeighbor)
                        .id(message.messageId)
                    }
                }
                .padding(.top, 18)
                .padding(.horizontal, ReaderFriendlyMarkdownView.readingInset)
                .padding(.bottom, 8)
                .overlay(alignment: .bottom) {
                    LiftedBottomAnchor(id: Self.endAnchor(block.conversationBlockId), lift: trailingEditorHeight)
                }
                .background(swipe.isDragging ? Self.dragTint : .clear)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { swipe.pageHeight = $0 }
                .onGeometryChange(for: Bool.self) { proxy in
                    proxy.frame(in: .scrollView(axis: .vertical)).minY < topInset - 0.5
                } action: { startsAboveView = $0 }
                .onGeometryChange(for: Bool.self) { proxy in
                    guard let viewport = proxy.bounds(of: .scrollView(axis: .vertical))?.height else { return false }
                    let visible = viewport - topInset - trailingEditorHeight
                    return proxy.frame(in: .scrollView(axis: .vertical)).maxY < topInset + visible / 4
                } action: { endsHigh = $0 }
                .onGeometryChange(for: Bool.self) { proxy in
                    guard let viewport = proxy.bounds(of: .scrollView(axis: .vertical))?.height else { return false }
                    return proxy.size.height <= viewport - topInset - trailingEditorHeight
                } action: { fitsInView = $0 }
                .onGeometryChange(for: Bool.self) { proxy in
                    guard let viewport = proxy.bounds(of: .scrollView(axis: .vertical))?.height else { return false }
                    let frame = proxy.frame(in: .scrollView(axis: .vertical))
                    return frame.maxY > viewport * 0.25 && frame.minY < viewport * 0.75
                } action: { isInReadingZone = $0 }
                .task(id: hintIsDue) {
                    guard hintIsDue else { return }
                    try? await Task.sleep(for: ResponseSwipeRules.hintDelay)
                    guard !Task.isCancelled else { return }
                    startSwipeHint()
                }
                // The blank space beside short lines and narrow tables has to count too.
                .contentShape(.rect)
                .gesture(ResponseSwipeGesture(
                    isEnabled: isPaged,
                    onBegan: beginSwipe,
                    onChanged: moveSwipe,
                    onEnded: endSwipe
                ))
            }
        }
        .frame(maxWidth: .infinity)
        // Scrolling to an id stops at the content margin, so this lands the responses just
        // below the overlay header, like the web row's scroll margin, with the vendor
        // buttons above them in view.
        .overlay(alignment: .top) {
            Color.clear.frame(height: 1).id(Self.topAnchor(block.conversationBlockId)).allowsHitTesting(false)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .task(id: TurnLearnedMemory.key(for: block.responseMessages)) {
            await learnedMemory.update(conversationId: conversation.conversationId, messages: block.responseMessages, auth: auth)
        }
        .onAppear(perform: autoSelectNewVendors)
        .onChange(of: availableVendors) { _, _ in autoSelectNewVendors() }
        .onChange(of: frontRequestKey, initial: true) { _, _ in showFrontRequestsReply() }
    }

    private static let dragTint = Color(uiColor: UIColor {
        UIColor.black.withAlphaComponent($0.userInterfaceStyle == .dark ? 0.16 : 0.06)
    })

    private var isPaged: Bool { maxVendors == 1 }

    /// Paged (phones), every card carries the turn's memory line, so it stays while swiping;
    /// side by side, only the first does.
    private func showsMemory(for message: Message) -> Bool {
        isPaged || message.messageId == filteredMessages.first?.messageId
    }

    /// The current response, then the one a swipe is bringing in.
    private var pagerMessages: [Message] {
        guard let vendor = swipe.neighbor?.vendor,
              let incoming = visibleMessages.last(where: { $0.aiVendor.rawValue == vendor }) else {
            return filteredMessages
        }
        return filteredMessages + [incoming]
    }

    private var hintIsDue: Bool {
        isPaged && isInReadingZone && availableVendors.count > 1
            && !visibleMessages.contains(where: \.isLoading) && !ResponseSwipeHint.wasSeen()
    }

    private func startSwipeHint() {
        guard !swipe.isDragging, !ResponseSwipeHint.wasSeen(),
              let current = effectiveSelected.first,
              let side = ResponseSwipeRules.hintSide(of: current, in: availableVendors),
              let vendor = ResponseSwipeRules.neighbor(of: current, in: availableVendors, side: side) else { return }
        ResponseSwipeHint.markSeen()
        swipe.page = width
        swipe.neighbor = .init(vendor: vendor, side: side)
        swipe.isShowingHint = true
        swipe.showLabel()
        let distance = reduceMotion ? 0 : ResponseSwipeRules.hintDistance
        swipe.runHint(distance: side == .next ? -distance : distance)
    }

    private func beginSwipe() {
        swipe.cancelHint()
        ResponseSwipeHint.markSeen()
        swipe.page = width
        swipe.isDragging = true
        swipe.showLabel()
    }

    private func moveSwipe(_ translation: CGFloat) {
        let side: ResponseSwipeRules.Side = translation < 0 ? .next : .previous
        let vendor = ResponseSwipeRules.neighbor(of: effectiveSelected.first, in: availableVendors, side: side)
        let neighbor = vendor.map { ResponseSwipeModel.Neighbor(vendor: $0, side: side) }
        if swipe.neighbor != neighbor { swipe.neighbor = neighbor }
        swipe.dx = vendor == nil ? ResponseSwipeRules.rubberBand(translation) : max(-width, min(width, translation))
    }

    private func endSwipe(translation: CGFloat, velocity: CGFloat, wasCancelled: Bool) {
        swipe.isDragging = false
        let target = !wasCancelled && ResponseSwipeRules.commits(dx: swipe.dx, velocity: velocity, page: width) ? swipe.neighbor : nil
        let landing = target.map { $0.side == .next ? -width : width } ?? 0
        let finish = {
            var transaction = Transaction()
            transaction.disablesAnimations = true
            withTransaction(transaction) {
                if let target { selectVendors([target.vendor]) }
                swipe.neighbor = nil
                swipe.dx = 0
            }
            swipe.hideLabelAfterLinger()
        }
        if reduceMotion {
            finish()
        } else {
            withAnimation(.spring(duration: 0.26, bounce: 0), completionCriteria: .logicallyComplete) {
                swipe.dx = landing
            } completion: {
                finish()
            }
        }
    }

    private var vendorToggle: some View {
        let options = availableVendors.map { CheckboxButtonGroup.Option(id: $0, label: AIVendor(rawValue: $0).displayName) }
        return Group {
            if dynamicTypeSize.isAccessibilitySize {
                // At the accessibility sizes the vendors go one under the other, each its own pill:
                // side by side they run off the screen. Each pill picks against the whole selection.
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(options) { option in
                        CheckboxButtonGroup(options: [option], selected: effectiveSelected, maxSelection: maxVendors, onChange: selectVendors)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    CheckboxButtonGroup(
                        options: options,
                        selected: effectiveSelected,
                        maxSelection: maxVendors,
                        onChange: selectVendors
                    )
                    .padding(.horizontal, 16)
                    .frame(minWidth: width)
                }
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            }
        }
        .padding(.top, 12)
    }

    /// Response.tsx handleVendorSelectionChange: the page stays where it is, and the new
    /// response shows from the same point. Only one that would end in the top quarter of the
    /// page or above it moves the page up, as little as shows the most of it, so the page is
    /// never left near blank below its end.
    private func selectVendors(_ vendors: [String]) {
        let wasInside = startsAboveView
        conversation.setVendorSelection(for: block.conversationBlockId, vendors: vendors)
        guard wasInside, let conversationScroll else { return }
        let id = block.conversationBlockId
        // After the new response has laid out, or this reads the old one's frame
        DispatchQueue.main.async {
            guard endsHigh else { return }
            if fitsInView {
                conversationScroll.scrollTo(Self.topAnchor(id), .top, true)
            } else {
                conversationScroll.scrollTo(Self.endAnchor(id), .bottom, true)
            }
        }
    }

    /// ConversationBlock's followLiveActivity: once the agent stops thinking and its panel
    /// folds, a page that had moved past the responses' top goes back to it. A user who scrolled
    /// the panel's end out of view is left where they are, and so is one who switched vendors:
    /// a panel leaving the page is not the agent stopping.
    private func thinkingChanged(_ messageId: String, _ thinking: Bool) {
        if thinking {
            thinkingMessages.insert(messageId)
            return
        }
        guard thinkingMessages.remove(messageId) != nil,
              filteredMessages.contains(where: { $0.messageId == messageId }),
              !filteredMessages.contains(where: { thinkingMessages.contains($0.messageId) }),
              startsAboveView, let conversationScroll, !conversationScroll.isFollowPaused else { return }
        conversationScroll.scrollTo(Self.topAnchor(block.conversationBlockId), .top, true)
    }

    static func topAnchor(_ blockId: String) -> String { "responses-top-\(blockId)" }
    static func endAnchor(_ blockId: String) -> String { "responses-end-\(blockId)" }

    /// The request in the composer's place: a new one (or the next in line) changes this.
    private var frontRequestKey: String? {
        conversation.waitingRequests.first.map { "\($0.messageId):\($0.request.requestId ?? "")" }
    }

    /// The reply a request in the composer's place asks about is shown, so what's being
    /// approved is on screen even when another model's reply was showing.
    private func showFrontRequestsReply() {
        guard let pending = conversation.waitingRequests.first,
              let message = visibleMessages.first(where: { $0.messageId == pending.messageId }) else { return }
        if let vendors = Self.vendors(showing: message.aiVendor.rawValue, shown: effectiveSelected, maxVendors: maxVendors) {
            selectVendors(vendors)
        }
    }

    /// The selection that shows `vendor` in place of the lowest-priority shown one, or nil when
    /// it already shows.
    static func vendors(showing vendor: String, shown: [String], maxVendors: Int) -> [String]? {
        shown.contains(vendor) ? nil : [vendor] + shown.prefix(max(0, maxVendors - 1))
    }

    private func autoSelectNewVendors() {
        let current = conversation.getVendorSelection(for: block.conversationBlockId)
        let newVendors = availableVendors.filter { !autoSelected.contains($0) && !current.contains($0) }
        autoSelected.formUnion(availableVendors)
        if !newVendors.isEmpty {
            conversation.setVendorSelection(for: block.conversationBlockId, vendors: current + newVendors)
        }
    }
}

struct UsageTotals: Equatable {
    var inputTokens = 0
    var outputTokens = 0
    var totalTokens = 0
    var tokensReadFromCache = 0
    var costUsd: Double?

    init() {}

    init(_ message: Message) {
        add(message)
    }

    /// One model's share of a reply: its tokens in and out make its total.
    init(_ share: ModelUsageShare) {
        inputTokens = share.inputTokens ?? 0
        outputTokens = share.outputTokens ?? 0
        totalTokens = inputTokens + outputTokens
        tokensReadFromCache = share.tokensReadFromCache ?? 0
        costUsd = share.costUsd
    }

    mutating func add(_ message: Message) {
        inputTokens += message.inputTokens ?? 0
        outputTokens += message.outputTokens ?? 0
        totalTokens += message.totalTokens ?? 0
        tokensReadFromCache += message.tokensReadFromCache ?? 0
        if let cost = message.costUsd { costUsd = (costUsd ?? 0) + cost }
    }

    mutating func add(_ other: UsageTotals) {
        inputTokens += other.inputTokens
        outputTokens += other.outputTokens
        totalTokens += other.totalTokens
        tokensReadFromCache += other.tokensReadFromCache
        if let cost = other.costUsd { costUsd = (costUsd ?? 0) + cost }
    }
}

// MARK: - Response card (TextContainer + Response.tsx)

struct ResponseCardView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var conversation: ConversationStore
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.conversationScroll) private var conversationScroll
    @Environment(\.trailingEditorHeight) private var trailingEditorHeight
    let block: ConversationBlock
    let message: Message
    let isLastResponseBlock: Bool
    /// The turn's "added to memory" state, shown above the actions; nil hides it.
    let learnedMemory: TurnLearnedMemory?
    let onSelectionChange: (AskSelection?) -> Void
    let swipe: ResponseSwipeModel
    let isSwipeNeighbor: Bool
    /// Told when this response's agent starts or stops thinking, and false when it leaves the page.
    var onThinkingChange: (Bool) -> Void = { _ in }

    @State private var isThinking = false

    /// Room kept between a followed activity panel's end and the trailing editor.
    static let followGap: CGFloat = 16
    static func activityEndAnchor(_ messageId: String) -> String { "activity-end-\(messageId)" }

    /// Nothing follows, so the bar takes up the group's 8pt below it and its buttons end where
    /// the scrolled page does.
    private var endsConversation: Bool { conversation.blocks.last?.conversationBlockId == block.conversationBlockId }

    private var hasAnyValidApiKey: Bool { auth.aiVendorAPIKeyStatusList.contains { $0.isAPIKeyValid == true } }
    /// Regenerate, Follow up and Ask post into this conversation, so a view-only viewer gets none
    /// of them; Fork stays, since it makes the viewer's own copy.
    private var canGenerate: Bool { isLastResponseBlock && conversation.conversationRole != .view }
    /// What the run waiting on the person asks, for this reply.
    private var waitingRequest: AwaitingInput? { conversation.awaitingInputs[message.messageId] }
    /// An Approval waiting on the person shows what it asks them to approve, exactly as the
    /// step wrote it, until the reply has text.
    private var approvalText: String? {
        guard let request = waitingRequest, request.kind == .approval,
              message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return request.content
    }
    /// The answer area's own placeholder: loading with no text yet. The activity panel
    /// never looks at the text (see ActivityPanel).
    private var isAwaitingText: Bool {
        message.isLoading && message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && approvalText == nil
    }
    private var isSelected: Bool { conversation.getSelectedResponse(for: block.conversationBlockId) == message.messageId }

    /// Fork needs a real persisted response; unlike regenerate, it shows on EVERY block.
    private var canFork: Bool {
        !conversation.conversationId.isEmpty && message.error == nil && message.hasRealId
    }

    /// The steps' whole texts live with a saved reply; the server answers its author only.
    private var canLoadStepTexts: Bool {
        !conversation.conversationId.isEmpty && message.hasRealId && !message.isLoading
    }

    private var canAsk: Bool {
        canGenerate && hasAnyValidApiKey && !message.isLoading && !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
                .padding(.bottom, 6)

            // Ruled off from the text below it like a byline (`.activityPanel`)
            let showsActivity = !(message.activity.isEmpty && !message.isLoading)
            ActivityPanel(
                events: message.activity,
                isLive: message.isLoading,
                citedSources: message.webSources,
                stopReason: message.stopReason,
                clock: message.runClock,
                loadStepTexts: canLoadStepTexts ? { [auth, conversationId = conversation.conversationId, messageId = message.messageId] in
                    guard let token = try? await auth.getAccessTokenSilently() else { return nil }
                    return await ActivityDetailService.get(token: token, conversationId: conversationId, messageId: messageId)
                } : nil,
                onThinkingChange: { thinking in
                    isThinking = thinking
                    onThinkingChange(thinking)
                }
            )
            // While the agent thinks, the page keeps the panel's end in view, above the
            // trailing editor stuck to the bottom of the page (ConversationBlock's follow)
            .overlay(alignment: .bottom) {
                if isThinking, !isSwipeNeighbor, let conversationScroll {
                    let anchor = Self.activityEndAnchor(message.messageId)
                    LiftedBottomAnchor(id: anchor, lift: trailingEditorHeight + Self.followGap) {
                        conversationScroll.follow(anchor, overflow: $0)
                    }
                }
            }
            .onDisappear {
                if isThinking { onThinkingChange(false) }
            }
            .padding(.bottom, showsActivity ? 14 : 0)
            .overlay(alignment: .bottom) {
                if showsActivity {
                    Rectangle().fill(Color(uiColor: AppTheme.UI.textPrimary.withAlphaComponent(0.12))).frame(height: 1)
                }
            }
            .padding(.bottom, showsActivity ? 18 : 0)

            ApprovalRoundsView(activity: message.activity)

            if let approvalText {
                ReplyMarkdown(streaming: .idle, text: approvalText, sources: nil, onSelectionChange: nil)
            } else if !isAwaitingText {
                ReplyMarkdown(
                    streaming: conversation.streamingText(for: message.messageId),
                    text: message.text,
                    sources: message.webSources,
                    onSelectionChange: selectionHandler
                )
            }
            if let request = waitingRequest, request.kind == .toolApproval {
                ToolCallArgsView(request: request)
            }

            if let error = message.error, !error.isEmpty {
                errorBanner(error)
            }
            if !message.isLoading, let sources = message.webSources, !sources.isEmpty {
                SourcesSection(sources: sources)
            }
            if let attachments = message.generatedAttachments, !attachments.isEmpty {
                GeneratedAttachmentsSection(attachments: attachments)
            }
            if !message.isLoading {
                ApprovalDecisionView(activity: message.activity)
            }
            if !message.isLoading, let stopReason = message.stopReason {
                StopReasonNote(reason: stopReason)
            }
            if let learnedMemory, !isSwipeNeighbor {
                LearnedMemoryLine(memory: learnedMemory)
            }
            if !isSwipeNeighbor, message.isLoading || canGenerate || canFork {
                actionBar
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var selectionHandler: ((String?) -> Void)? {
        guard canAsk else { return nil }
        let blockId = block.conversationBlockId
        let message = message
        return { text in
            onSelectionChange(text.map { AskSelection(text: $0, blockId: blockId, message: message) })
        }
    }

    /// The vendor with a model tag on the left; the copy icon on the right. At the accessibility
    /// sizes the tag goes under the vendor: beside it, a model's name keeps a few letters.
    private var header: some View {
        let stacked = dynamicTypeSize.isAccessibilitySize
        let names = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 8))
        return HStack(alignment: stacked ? .top : .center, spacing: 8) {
            names {
                VendorBrandName(vendor: message.aiVendor)
                    .webText(16, 500, lineHeight: 24.8)
                    .foregroundStyle(AppTheme.textPrimary)
                    .lineLimit(1)
                    .fixedSize()
                if let model = message.model, !model.isEmpty {
                    Text(model)
                        .webText(11, lineHeight: 20)
                        .foregroundStyle(AppTheme.textMuted)
                        .webTextAccessibilityFrame()
                        .webLineLimit(1)
                        .truncationMode(.tail)
                        .padding(.horizontal, 8)
                        .frame(minHeight: 20)
                        .background(AppTheme.surfaceInset)
                        .clipShape(WrappingPillShape(wraps: dynamicTypeSize.isLargerThanDefault))
                        .accessibilityLabel(Spoken.model(model))
                }
            }
            Spacer(minLength: 0)
            CopyReplyButton(streaming: conversation.streamingText(for: message.messageId), text: message.text)
        }
        .frame(minHeight: 32)
    }

    private func errorBanner(_ error: String) -> some View {
        Text(message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
             ? L("conversation.response.generationFailed", ["reason": error])
             : L("conversation.response.streamInterrupted", ["reason": error]))
            .webText(13.6, lineHeight: 19.04)
            .foregroundStyle(AppTheme.danger)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.danger, lineWidth: 1))
            .padding(.vertical, 8)
    }


    /// `.responseActionButtonsWrapper`: spans the screen edge to edge at the end of the response.
    private var actionBar: some View {
        // At the accessibility sizes the buttons stack: side by side, their labels don't fit.
        let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            if message.isLoading {
                // While the run waits on the person, Stop is in the request that took the
                // composer's place.
                if waitingRequest == nil {
                    ActionPill(label: L("conversation.response.stop")) {
                        conversation.stopGenerating(blockId: block.conversationBlockId, vendor: message.aiVendor)
                    }
                }
            } else {
                if canGenerate {
                    ActionPill(label: L("conversation.response.regenerate"), icon: "refresh-icon", disabled: !hasAnyValidApiKey) {
                        Task {
                            await conversation.generateResponsesStream(blockId: block.conversationBlockId, vendorToRegenerate: message.aiVendor)
                        }
                    }
                }
                if canGenerate, !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    ActionPill(
                        label: isSelected ? L("conversation.response.selected") : L("conversation.response.followUp"),
                        icon: isSelected ? nil : "send-icon",
                        disabled: isSelected || !hasAnyValidApiKey
                    ) {
                        conversation.followUp(fromBlock: block.conversationBlockId, messageId: message.messageId)
                    }
                }
                if canFork {
                    ActionPill(label: L("conversation.response.fork"), icon: "git-fork", iconLeads: true, style: .secondary) {
                        Task { await conversation.forkFromMessage(message.messageId) }
                    }
                    .accessibilityHint(L("conversation.response.forkHint"))
                }
            }
        }
        .padding(.top, 16)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity)
        .modifier(ResponseSwipeOffset(model: swipe, factor: -1))
        .padding(.horizontal, -ReaderFriendlyMarkdownView.readingInset)
        .padding(.bottom, endsConversation ? -8 : 0)
        .zIndex(10)
    }

    /// "$1.23" / "$0.0421" — sub-dollar amounts keep enough decimals for sub-cent turns.
    static func formatUsd(_ cost: Double) -> String {
        cost >= 1 ? String(format: "$%.2f", cost) : String(format: "$%.4f", cost)
    }
}

/// A reply's markdown. While the reply streams, its text comes from `streaming`, which only
/// this view watches, so the conversation around it doesn't render again on every update.
private struct ReplyMarkdown: View {
    @ObservedObject var streaming: StreamingText
    let text: String
    let sources: [WebSource]?
    let onSelectionChange: ((String?) -> Void)?

    var body: some View {
        ReaderFriendlyMarkdownView(
            text: streaming === StreamingText.idle ? text : streaming.text,
            sources: sources,
            options: .init(turnTextSize: 16),
            onSelectionChange: onSelectionChange
        )
    }
}

/// Copies what the reply shows, streamed text included.
private struct CopyReplyButton: View {
    @ObservedObject var streaming: StreamingText
    let text: String

    var body: some View {
        CopyToClipboardButton(
            content: streaming === StreamingText.idle ? text : streaming.text,
            accessibilityLabel: L("common.textContainer.copyResponse"),
            style: .turn
        )
    }
}

/// `.responseActionButtonsWrapper button`: the boards' 34pt pills in Roboto 14/500, 14pt in from
/// the 1pt border, the 14pt icon 8pt from the text (Fork's leads it).
private struct ActionPill: View {
    enum Style { case primary, secondary }

    let label: String
    var icon: String?
    var iconLeads = false
    var style: Style = .primary
    var disabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if iconLeads { iconView }
                Text(label).webText(14, 500)
                if !iconLeads { iconView }
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, 15)
            .padding(.vertical, 6)
            .frame(minHeight: 34)
            .background(background)
            .clipShape(Capsule())
            .overlay {
                if style == .secondary {
                    Capsule().strokeBorder(AppTheme.border, lineWidth: 1)
                }
            }
        }
        .buttonStyle(WebPressStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
    }

    /// The icon follows the text size, as the label beside it does.
    @ViewBuilder private var iconView: some View {
        if let icon { WebIcon(name: icon, size: DSFont.scaledSize(14), color: foreground) }
    }

    private var foreground: Color { style == .primary ? AppTheme.textOnPrimary : AppTheme.textPrimary }

    private var background: Color {
        guard style == .primary else { return .clear }
        return disabled ? AppTheme.surfaceInset : AppTheme.primaryFill
    }
}

// MARK: - Sources (`.sourcesSection`)

struct SourcesSection: View {
    let sources: [WebSource]

    private static var font: UIFont { DSFont.ui(12) }
    private static let indexGap = LayoutUnit.truncating(5.6)

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var width: CGFloat?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(L("conversation.response.sources"))
                .webText(12, 600, lineHeight: 20.4)
                .foregroundStyle(AppTheme.textMuted)
            VStack(alignment: .leading, spacing: LayoutUnit.truncating(3.2)) {
                ForEach(sources, id: \.index) { source in
                    row(source)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .padding(.top, 8 + 1)
        .overlay(alignment: .top) { Rectangle().fill(AppTheme.border).frame(height: 1) }
        .padding(.top, 8)
    }

    @ViewBuilder private func row(_ source: WebSource) -> some View {
        let index = "[\(source.index)]"
        if let destination = source.destination {
            linkRow(source, index: index, destination: destination)
        } else {
            // Nowhere to open, so the reference is the only place it can be read: it wraps
            // whole, and it can be selected and copied like the reply above it.
            HStack(alignment: .top, spacing: Self.indexGap) {
                indexText(index)
                Self.reference(source)
                    .accessibilityIdentifier(source.isTraining ? "sources-section-training" : "sources-section-reference")
            }
        }
    }

    /// A source with nowhere to open: its title, then what it is (a note, an email, training
    /// knowledge) in muted text. An untitled one is named by what it is.
    static func reference(_ source: WebSource) -> WebSelectableText {
        let titled = !source.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let note = titled ? SourceKind.note(origin: source.origin, ref: source.ref) : nil
        return WebSelectableText(text: source.displayTitle, font: font, lineHeight: 20.4, color: AppTheme.UI.textPrimary,
                                 trailing: note.map { ($0, AppTheme.UI.textMuted) })
    }

    private func indexText(_ index: String) -> some View {
        Text(index)
            .webText(12, lineHeight: 20.4)
            .monospacedDigit()
            .foregroundStyle(AppTheme.textMuted)
    }

    private func linkRow(_ source: WebSource, index: String, destination: SourceDestination) -> some View {
        let indexWidth = LayoutUnit.ceiling(index.size(withAttributes: [.font: Self.font]).width)
        let title = source.displayTitle
        // Larger text wraps the whole title (`webLineLimit`), so it isn't cut to the line.
        let fitted = dynamicTypeSize.isLargerThanDefault ? (text: title, isTruncated: false)
            : title.webTruncated(toFit: width.map { $0 - indexWidth - Self.indexGap } ?? .infinity, font: Self.font)
        return HStack(alignment: .firstTextBaseline, spacing: Self.indexGap) {
            indexText(index)
            SourceLink(destination: destination) {
                // Chrome's ellipsis isn't part of the text, so the underline stops before it.
                Text(joining: Text(verbatim: fitted.text).underline(), Text(verbatim: fitted.isTruncated ? "\u{2026}" : ""))
                    .webText(12, lineHeight: 20.4)
                    .foregroundStyle(AppTheme.textPrimary)
                    .webLineLimit(1)
                    .truncationMode(.tail)
            }
        }
    }
}

// MARK: - Stop reason (StopReasonNote)

/// A note under the answer explaining why generation ended; a normal finish renders nothing.
struct StopReasonNote: View {
    let reason: String

    private static let normal: Set<String> = ["end_turn", "stop", "stop_sequence", "tool_use", "tool_calls"]
    private static let refusal: Set<String> = ["refusal", "content_filter", "safety", "recitation", "blocklist", "prohibited_content", "malformed_function_call"]
    private static let truncation: Set<String> = ["max_tokens", "length", "model_length", "max_output_tokens"]
    /// Not a vendor reason: set on a reply the user stopped mid-generation.
    static let cancelled = "cancelled"
    /// Not a vendor reason: set on a reply the server lost before it finished.
    static let interrupted = "interrupted"

    private var normalized: String { reason.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }

    var body: some View {
        let r = normalized
        if r.isEmpty || Self.normal.contains(r) {
            EmptyView()
        } else if Self.refusal.contains(r) {
            boxed(L("conversation.stopReason.refusal", ["reason": r]), color: AppTheme.danger, border: AppTheme.danger, size: 13.6)
        } else if Self.truncation.contains(r) {
            boxed(L("conversation.stopReason.truncated", ["reason": r]), color: AppTheme.textMuted, border: AppTheme.border, size: 12.8)
        } else if r == Self.cancelled {
            boxed(L("conversation.stopReason.cancelled"), color: AppTheme.textMuted, border: AppTheme.border, size: 12.8)
        } else if r == Self.interrupted {
            boxed(L("conversation.stopReason.interrupted"), color: AppTheme.textMuted, border: AppTheme.border, size: 12.8)
        } else {
            Text(L("conversation.stopReason.finished", ["reason": r]))
                .font(DSFont.roboto(11.2).smallCaps())
                .kerning(0.224)
                .foregroundStyle(AppTheme.textMuted)
                .opacity(0.7)
                .padding(.top, 5.6)
        }
    }

    private func boxed(_ text: String, color: Color, border: Color, size: CGFloat) -> some View {
        Text(text)
            .webText(size, lineHeight: size * 1.4)
            .foregroundStyle(color)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(border, lineWidth: 1))
            .padding(.vertical, 8)
    }
}

// MARK: - Learned memory lives in LearnedMemoryViews.swift

/// `@keyframes pulse`: scales to 0.75 and fades to 0.35 over 1.2s.
struct PulseDot: View {
    var size: CGFloat = 6
    var color: Color = AppTheme.textMuted
    @State private var low = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
            .scaleEffect(low ? 0.75 : 1)
            .opacity(low ? 0.35 : 1)
            .onAppear {
                guard Pulse.mayRun(reduceMotion: reduceMotion) else { return }
                withAnimation(.easeInOut(duration: 0.6).repeatForever(autoreverses: true)) { low = true }
            }
    }
}

/// Whether a pulse that loops for as long as its view shows may run. Under Reduce Motion it stays
/// still. Nor does it run in UI tests: it would never let XCTest see the app go idle, and the
/// accessibility audit reads pixels that change while it measures them.
enum Pulse {
    static func mayRun(reduceMotion: Bool) -> Bool {
        #if DEBUG
        if CommandLine.arguments.contains("--ui-testing") { return false }
        #endif
        return !reduceMotion
    }
}

// MARK: - Attachments

/// Download cards for generated files; short-lived URLs resolve on tap.
struct GeneratedAttachmentsSection: View {
    let attachments: [AttachmentRef]

    var body: some View {
        WebFlowLayout(spacing: 8) {
            ForEach(attachments, id: \.attachmentId) { attachment in
                AttachmentCard(attachment: attachment, fallbackName: "attachment")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 12)
    }
}

/// AttachmentCard.module.scss: document icon, filename + "PDF · 15 KB", download icon;
/// tapping resolves the URL (spinner while pending); failures show an inline retry.
struct AttachmentCard: View {
    @EnvironmentObject var auth: AuthStore
    let attachment: AttachmentRef
    let fallbackName: String

    @State private var isLoading = false
    @State private var failed = false
    /// The downloaded file while the preview shows it.
    @State private var preview: URL?

    private var filename: String { attachment.filename ?? fallbackName }

    private var typeLabel: String {
        if let subtype = attachment.mediaType?.split(separator: "/").dropFirst().first {
            return subtype.split(separator: "+").first.map { $0.uppercased() } ?? L("common.attachmentCard.fileFallback")
        }
        if filename.contains("."), let ext = filename.split(separator: ".").last { return ext.uppercased() }
        return L("common.attachmentCard.fileFallback")
    }

    private var sizeLabel: String? {
        guard let bytes = attachment.sizeBytes, bytes >= 0 else { return nil }
        if bytes < 1024 { return "\(bytes) B" }
        var value = Double(bytes)
        var unit = -1
        let units = ["KB", "MB", "GB"]
        repeat {
            value /= 1024
            unit += 1
        } while value >= 1024 && unit < units.count - 1
        let number = value >= 10 ? String(Int(value.rounded())) : String(format: "%.1f", value)
        return "\(number) \(units[unit])"
    }

    var body: some View {
        Button(action: open) {
            HStack(spacing: 10.4) {
                WebIcon(name: "document", size: 22, color: AppTheme.primary)
                VStack(alignment: .leading, spacing: 1.6) {
                    WebTruncatedLine(filename)
                        .webText(13.6, 600)
                        .foregroundStyle(AppTheme.textPrimary)
                    Text(failed ? L("common.attachmentCard.error") : [typeLabel, sizeLabel].compactMap { $0 }.joined(separator: " · "))
                        .webText(11.52)
                        .foregroundStyle(failed ? AppTheme.danger : AppTheme.textPrimary)
                }
                if isLoading {
                    ProgressView().controlSize(.small).padding(.leading, 4)
                } else {
                    WebIcon(name: "download", size: 18, color: AppTheme.textPrimary).padding(.leading, 4)
                }
            }
            .padding(.horizontal, 13.6)
            .padding(.vertical, 9.6)
            .frame(maxWidth: 320, alignment: .leading)
            .background(AppTheme.surface)
            .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
        }
        .buttonStyle(WebPressStyle())
        .quickLookPreview($preview)
        .onChange(of: preview) { closed, _ in
            if let closed { AttachmentFiles.remove(closed) }
        }
    }

    private func open() {
        guard !isLoading else { return }
        failed = false
        isLoading = true
        Task {
            defer { isLoading = false }
            do {
                let token = try await auth.getAccessTokenSilently()
                let url = try await AttachmentService.viewURL(token: token, attachmentId: attachment.attachmentId)
                let name = AttachmentFiles.fileName(attachment.filename, mediaType: attachment.mediaType, fallback: fallbackName)
                preview = try await AttachmentFiles.download(url, named: name)
            } catch {
                failed = true
            }
        }
    }
}

/// Read-only thumbnails on resolved request cards (`.resolvedStrip`): images via
/// presigned GETs (tap opens), PDFs as download cards on their own row.
struct ResolvedAttachmentThumbnails: View {
    @EnvironmentObject var auth: AuthStore
    let attachments: [AttachmentRef]
    @State private var urls: [String: URL] = [:]
    /// The downloaded image while the preview shows it.
    @State private var preview: URL?
    /// The images are within `lead` screens of the page. Every loaded turn is laid out, and a long
    /// chat can hold hundreds of them.
    @State private var isNear = false

    /// How many screens before they come into view the images are asked for.
    static let lead: CGFloat = 1
    /// Turns that come in above the page are on it until it has moved, and a flick passes many.
    static let settleTime: Duration = .milliseconds(150)

    private var images: [AttachmentRef] { attachments.filter { !$0.isPDF } }
    private var pdfs: [AttachmentRef] { attachments.filter(\.isPDF) }

    var body: some View {
        WebFlowLayout(spacing: 8) {
            ForEach(images.filter { urls[$0.attachmentId] != nil }, id: \.attachmentId) { attachment in
                if let url = urls[attachment.attachmentId] {
                    Button { Task { await open(attachment, from: url) } } label: {
                        AsyncImage(url: url) { phase in
                            switch phase {
                            case .success(let image): image.resizable().scaledToFill()
                            case .failure:
                                WebIcon(name: "image-attachment-icon", size: 22, color: AppTheme.textPrimary)
                                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                                    .background(AppTheme.surface)
                            default: AppTheme.surface
                            }
                        }
                        .frame(width: 64, height: 64)
                        .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
                        .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(attachment.filename ?? L("common.attachmentCard.fileFallback"))
                }
            }
            ForEach(pdfs, id: \.attachmentId) { attachment in
                AttachmentCard(attachment: attachment, fallbackName: "document.pdf")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 12)
        .onGeometryChange(for: Bool.self) { proxy in
            guard let page = proxy.bounds(of: .scrollView(axis: .vertical))?.height else { return true }
            return Self.isNear(proxy.frame(in: .scrollView(axis: .vertical)), pageHeight: page)
        } action: { isNear = $0 }
        .task(id: isNear ? images.map(\.attachmentId).joined(separator: ",") : "") { await loadURLs() }
        .quickLookPreview($preview)
        .onChange(of: preview) { closed, _ in
            if let closed { AttachmentFiles.remove(closed) }
        }
    }

    private func open(_ attachment: AttachmentRef, from url: URL) async {
        let name = AttachmentFiles.fileName(attachment.filename, mediaType: attachment.mediaType, fallback: "image")
        preview = try? await AttachmentFiles.download(url, named: name)
    }

    /// `frame` is where the images are, from the top of the page.
    static func isNear(_ frame: CGRect, pageHeight: CGFloat) -> Bool {
        frame.maxY > -pageHeight * lead && frame.minY < pageHeight * (1 + lead)
    }

    private func loadURLs() async {
        guard isNear, auth.isAuthenticated, images.contains(where: { urls[$0.attachmentId] == nil }) else { return }
        try? await Task.sleep(for: Self.settleTime)
        guard !Task.isCancelled, let token = try? await auth.getAccessTokenSilently() else { return }
        for attachment in images where urls[attachment.attachmentId] == nil {
            if let url = try? await AttachmentService.viewURL(token: token, attachmentId: attachment.attachmentId) {
                urls[attachment.attachmentId] = url
            }
        }
    }
}

/// `flex-wrap: wrap` — children flow onto new rows.
struct WebFlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .greatestFiniteMagnitude
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, maxX: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.init(width: width, height: nil))
            if x > 0, x + size.width > width {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            x += size.width + spacing
            maxX = max(maxX, x - spacing)
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: min(maxX, width), height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.init(width: bounds.width, height: nil))
            if x > bounds.minX, x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}
