import SwiftUI

/// One turn of the conversation as the Outline lists it (outline.models.ts).
struct OutlineItem: Identifiable, Equatable {
    let id: String
    let number: Int
    let prompt: String
    let meta: String
    let isGenerating: Bool
    /// False for a turn on an older page: its `id` is the turn's, not a block's on screen.
    var isLoaded = true
}

/// The conversation's turns for the Outline and the turn in view (useConversationOutline).
enum ChatOutline {
    /// A turn is a block that was sent; the empty editor block after the last turn is not one.
    static func isTurn(_ block: ConversationBlock) -> Bool {
        block.status == .resolved || block.isLoading || !block.responseMessages.isEmpty
    }

    /// The loaded turns, numbered after the `olderTurns` before them.
    static func items(blocks: [ConversationBlock], olderTurns: Int = 0, vendorName: (String) -> String, now: Date = Date()) -> [OutlineItem] {
        blocks
            .filter(isTurn)
            .enumerated()
            .map { index, block in
                var vendors: [String] = []
                for message in block.responseMessages where !vendors.contains(message.aiVendor.rawValue) {
                    vendors.append(message.aiVendor.rawValue)
                }
                let names = vendors.map(vendorName).joined(separator: ", ")
                let time = block.sentAt.map { Calendar.current.isDate($0, inSameDayAs: now) ? ServerDate.time($0) : ServerDate.dateTime($0) } ?? ""
                let parts = block.isLoading
                    ? [names, time]
                    : [L("conversation.outline.responses", ["count": block.responseMessages.count]), names, time]
                return OutlineItem(
                    id: block.conversationBlockId,
                    number: olderTurns + index + 1,
                    prompt: plainPrompt(block.prompt),
                    meta: parts.filter { !$0.isEmpty }.joined(separator: " · "),
                    isGenerating: block.isLoading
                )
            }
    }

    /// The turns before the loaded ones, from the whole chat's list.
    static func olderItems(outline: [OutlineTurn], olderTurns: Int) -> [OutlineItem] {
        outline.prefix(olderTurns).enumerated().map { index, turn in
            OutlineItem(
                id: turn.promptMessageId,
                number: index + 1,
                prompt: turn.preview.isEmpty ? "…" : turn.preview,
                meta: L("conversation.outline.responses", ["count": turn.responseMessageIds.count]),
                isGenerating: false,
                isLoaded: false
            )
        }
    }

    /// The turn in view, or the last one when the view isn't on one, and its place in the whole chat.
    static func headerTurn(blocks: [ConversationBlock], olderTurns: Int, viewedId: String?) -> HeaderTurn? {
        let turns = blocks.filter(isTurn)
        guard let index = turns.firstIndex(where: { $0.conversationBlockId == viewedId }) ?? turns.indices.last else { return nil }
        return HeaderTurn(number: olderTurns + index + 1, prompt: plainPrompt(turns[index].prompt), count: olderTurns + turns.count)
    }

    /// A prompt as one plain line, for the places that name a turn (the Outline, the header):
    /// markdown's emphasis, strikethrough, code, heading, quote, fence and link marks dropped,
    /// whitespace runs collapsed. Word-internal underscores and asterisks (snake_case, 2*3) stay.
    /// The web's `plainPrompt`.
    static func plainPrompt(_ prompt: String) -> String {
        let rules: [(String, String, NSRegularExpression.Options)] = [
            (#"^\s*```.*$"#, "", .anchorsMatchLines),
            (#"^\s{0,3}(#{1,6}\s+|>\s?)"#, "", .anchorsMatchLines),
            (#"!?\[([^\]]*)\]\([^)]*\)"#, "$1", []),
            (#"(\*\*|__)(?=\S)(.+?)(?<=\S)\1"#, "$2", []),
            (#"(?<![\w*])\*(?=\S)(.+?)(?<=\S)\*(?![\w*])"#, "$1", []),
            (#"(?<![\w_])_(?=\S)(.+?)(?<=\S)_(?![\w_])"#, "$1", []),
            (#"~~(?=\S)(.+?)(?<=\S)~~"#, "$1", []),
            (#"`([^`]+)`"#, "$1", []),
            (#"\s+"#, " ", []),
        ]
        var text = prompt
        for (pattern, template, options) in rules {
            guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { continue }
            text = regex.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: template)
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The turn in view, or the last turn when the view isn't on one.
    static func currentId(items: [OutlineItem], viewedId: String?) -> String? {
        if let viewedId, items.contains(where: { $0.id == viewedId }) { return viewedId }
        return items.last?.id
    }

    /// The last block whose top has passed 30% of the way down the view: the same band the
    /// web's viewport observer reports (`rootMargin: -10% 0 -70% 0`).
    static func viewedBlockId(blockTops: [(id: String, top: CGFloat)], scrollOffset: CGFloat, viewportHeight: CGFloat) -> String? {
        let line = scrollOffset + viewportHeight * 0.3
        return blockTops.sorted { $0.top < $1.top }.last { $0.top <= line }?.id ?? blockTops.min { $0.top < $1.top }?.id
    }
}

/// One vendor's usage summed over the conversation (conversationUsageByVendor).
struct VendorUsage: Identifiable, Equatable {
    let vendor: AIVendor
    var totals: UsageTotals
    var id: String { vendor.rawValue }

    /// Every vendor that answered with usage data, in the order they first answered: in the turns
    /// before the loaded ones (`older`), then in `blocks`. A reply that also ran on other models
    /// counts each model's share under its own vendor; the conversation's totals don't change.
    static func byVendor(_ blocks: [ConversationBlock], older: [VendorUsage] = []) -> [VendorUsage] {
        var result: [VendorUsage] = []
        func add(_ vendor: AIVendor, _ usage: UsageTotals) {
            if let index = result.firstIndex(where: { $0.vendor == vendor }) {
                result[index].totals.add(usage)
            } else {
                result.append(VendorUsage(vendor: vendor, totals: usage))
            }
        }
        older.forEach { add($0.vendor, $0.totals) }
        for block in blocks {
            for message in block.responseMessages where message.inputTokens != nil || message.outputTokens != nil || message.totalTokens != nil || message.costUsd != nil {
                if let shares = message.usageByModel, !shares.isEmpty {
                    shares.forEach { add(AIVendor(rawValue: $0.aiVendor), UsageTotals($0)) }
                } else {
                    add(message.aiVendor, UsageTotals(message))
                }
            }
        }
        return result
    }
}

extension VendorUsage {
    init?(json: JSONValue) {
        guard let vendor = json["aiVendor"]?.string else { return nil }
        var totals = UsageTotals()
        totals.inputTokens = json["inputTokens"]?.int ?? 0
        totals.outputTokens = json["outputTokens"]?.int ?? 0
        totals.totalTokens = json["totalTokens"]?.int ?? 0
        totals.tokensReadFromCache = json["tokensReadFromCache"]?.int ?? 0
        totals.costUsd = json["costUsd"]?.double
        self.init(vendor: AIVendor(rawValue: vendor), totals: totals)
    }
}

// MARK: - Outline sheet (Outline.module.scss .sheet)

/// 📱 The conversation's turns in a bottom sheet over a scrim; a tap jumps to that turn.
struct OutlineSheet: View {
    @EnvironmentObject private var conversation: ConversationStore
    @EnvironmentObject private var toasts: ToastCenter
    @Environment(\.windowHeight) private var windowHeight
    /// The loaded turns.
    let items: [OutlineItem]
    /// How many turns lie before them.
    var olderTurns = 0
    let currentId: String?
    let onSelect: (String) -> Void
    let onClose: () -> Void
    /// The turn being loaded back to; the sheet stays open until it is there.
    @State private var awaited: String?
    @State private var loadBack: Task<Void, Never>?

    private var rows: [OutlineItem] {
        ChatOutline.olderItems(outline: conversation.outline ?? [], olderTurns: olderTurns) + items
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            Color.black.opacity(0.4)
                .ignoresSafeArea()
                .onTapGesture(perform: onClose)
                .accessibilityHidden(true)

            VStack(spacing: 0) {
                Capsule()
                    .fill(AppTheme.textMuted.opacity(0.6))
                    .frame(width: 36, height: 4)
                    .padding(.bottom, 8)
                header
                ScrollViewReader { proxy in
                    ScrollView {
                        let rows = rows
                        LazyVStack(spacing: 2) {
                            if olderTurns > 0, conversation.outline == nil { olderRowsLoader }
                            ForEach(rows) { item in
                                row(item)
                            }
                        }
                        // A long chat's list starts far above the turn being read.
                        .onChange(of: rows.count, initial: true) { _, _ in
                            if olderTurns > 0, let currentId { proxy.scrollTo(currentId, anchor: .center) }
                        }
                    }
                    .scrollBounceBehavior(.basedOnSize)
                }
            }
            .padding(.horizontal, 8)
            .padding(.top, 8)
            .padding(.bottom, 20)
            .frame(maxWidth: .infinity)
            .frame(maxHeight: windowHeight * 0.8, alignment: .top)
            .fixedSize(horizontal: false, vertical: true)
            .background(
                UnevenRoundedRectangle(topLeadingRadius: 16, topTrailingRadius: 16)
                    .fill(AppTheme.surface)
                    .shadow(color: .black.opacity(0.3), radius: 20, y: -12)
                    .ignoresSafeArea(edges: .bottom)
            )
            .accessibilityElement(children: .contain)
            .accessibilityAddTraits(.isModal)
            .accessibilityLabel(L("conversation.outline.title"))
        }
        .transition(.opacity)
        // For every load of the chat, which drops the list of the one before. Unstructured: closing
        // the sheet must not cancel a list that's already on its way.
        .onChange(of: conversation.openLoad, initial: true) { Task { await conversation.loadOutline() } }
        .onDisappear {
            loadBack?.cancel()
            if awaited != nil { conversation.stopSeeking() }
        }
    }

    private var olderRowsLoader: some View {
        Group {
            if conversation.outlineState == .failed {
                OlderTurnsRetry { await conversation.loadOutline() }
            } else {
                ProgressView().controlSize(.small).accessibilityLabel(L("conversation.olderTurns.loading"))
            }
        }
        .frame(maxWidth: .infinity, minHeight: 52)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("outline-older-loader")
    }

    private func pick(_ item: OutlineItem) {
        guard !item.isLoaded else {
            onSelect(item.id)
            onClose()
            return
        }
        guard awaited == nil else { return }
        awaited = item.id
        loadBack = Task {
            let blockId = await conversation.loadBack(toTurn: item.id)
            guard !Task.isCancelled else { return }
            awaited = nil
            if let blockId {
                onSelect(blockId)
                onClose()
            } else {
                toasts.showToast(conversation.olderRefusal ?? L("conversation.olderTurns.failed"))
            }
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Text(L("conversation.outline.title")).webText(16, 600).foregroundStyle(AppTheme.textPrimary)
            Text(L("conversation.outline.turns", ["count": olderTurns + items.count])).webText(16).foregroundStyle(AppTheme.textMuted)
            Spacer(minLength: 0)
            Button(action: onClose) {
                WebIcon(name: "close", size: 16, color: AppTheme.textPrimary)
                    .frame(width: 36, height: 36)
                    .background(AppTheme.overlayHover)
                    .clipShape(Circle())
            }
            .buttonStyle(WebPressStyle())
            .accessibilityLabel(L("conversation.outline.close"))
            .accessibilityIdentifier("outline-sheet-close")
        }
        .padding(.leading, 10)
        .padding(.trailing, 4)
        .frame(minHeight: 44)
    }

    private func row(_ item: OutlineItem) -> some View {
        let isCurrent = item.id == currentId
        return Button {
            pick(item)
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Text("\(item.number)")
                    .webText(11, 500)
                    .webLineLimit(1)
                    .foregroundStyle(isCurrent ? AppTheme.textOnPrimary : AppTheme.textMuted)
                    .padding(.horizontal, item.number > 99 ? 5 : 0)
                    .frame(minWidth: DSFont.scaledSize(20), minHeight: DSFont.scaledSize(20))
                    .background(isCurrent ? AppTheme.primaryFill : AppTheme.surfaceInset)
                    .clipShape(Capsule())
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    WebTruncatedLine(item.prompt)
                        .webText(14.5, lineHeight: 19.575)
                        .foregroundStyle(AppTheme.textPrimary)
                    if !item.meta.isEmpty || item.isGenerating {
                        HStack(spacing: 6) {
                            if item.isGenerating { PulseDot(size: 8, color: AppTheme.primary) }
                            if item.id == awaited { ProgressView().controlSize(.mini).accessibilityLabel(L("conversation.olderTurns.loading")) }
                            WebTruncatedLine(item.meta)
                                .webText(11.5)
                                .foregroundStyle(AppTheme.textMuted)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(minHeight: 52, alignment: .top)
            .background(isCurrent ? AppTheme.primarySubtle : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
            .contentShape(Rectangle())
        }
        .buttonStyle(WebPressStyle())
        .accessibilityIdentifier("outline-row-\(item.id)")
        .accessibilityAddTraits(isCurrent ? .isSelected : [])
    }
}
