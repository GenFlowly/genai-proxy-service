import SwiftUI

/// How the agents list writes counts and dates: grouped numbers, "Nov 28" this year.
enum AgentTileFormat {
    static func number(_ value: Int) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_US")
        formatter.numberStyle = .decimal
        return formatter.string(from: NSNumber(value: value)) ?? String(value)
    }

    /// "Nov 28", or "Nov 28, 2025" in another year (local time).
    static func shortDate(_ date: Date, now: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US")
        let sameYear = Calendar.current.isDate(date, equalTo: now, toGranularity: .year)
        formatter.dateFormat = sameYear ? "MMM d" : "MMM d, yyyy"
        return formatter.string(from: date)
    }

    /// "Nov 28, 2026 · 2:31 PM" (local time).
    static func dateAndTime(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US")
        formatter.dateFormat = "MMM d, yyyy · h:mm a"
        return formatter.string(from: date)
    }

    /// "2 steps · Used 1,284 times", "9 steps · Never used".
    static func usageLine(steps: Int, uses: Int) -> String {
        let usage = uses > 0
            ? L("agentsPage.agentTile.usedTimes", ["count": number(uses)])
            : L("agentsPage.agentTile.neverUsed")
        return L("agentsPage.agentTile.stepCount", ["count": steps]) + " · " + usage
    }

    static func accent(_ kind: AgentPath.Kind) -> Color {
        switch kind {
        case .llm: return AppTheme.accentViolet
        case .memory: return AppTheme.accentAmber
        case .human: return AppTheme.accentTeal
        case .tools: return AppTheme.danger
        case .forEach: return AppTheme.primary
        case .loop, .parallel, .route: return AppTheme.accentGreen
        case .folded, .other: return AppTheme.border
        }
    }

    /// The tool loop's colour (the Tools step's accent).
    static let loopColor = AppTheme.danger

    /// The loop mark sized to sit inside a line of text.
    static func inlineLoopIcon(size: CGFloat) -> Image {
        let rect = CGRect(x: 0, y: 0, width: size, height: size)
        let drawn = UIGraphicsImageRenderer(size: rect.size).image { _ in
            UIImage(named: "refresh-icon")?.draw(in: rect)
        }
        return Image(uiImage: drawn.withRenderingMode(.alwaysTemplate))
    }
}

/// The tile's small rounded labels: category, System, Default, Template.
private struct TileBadge: View {
    enum Style { case neutral, system, selected, outlined }
    let text: String
    let style: Style

    var body: some View {
        Text(text)
            .webText(11.2, style == .neutral ? 500 : 600, lineHeight: 11.2)
            .kerning(0.224)
            .foregroundStyle(foreground)
            .webTextAccessibilityFrame()
            .fixedSize()
            .padding(.horizontal, 9.6)
            .padding(.vertical, 4)
            .background(background)
            .clipShape(Capsule())
            .overlay(Capsule().strokeBorder(stroke, lineWidth: 1))
    }

    private var foreground: Color {
        switch style {
        case .neutral: return AppTheme.textMuted
        case .system: return AppTheme.systemBadgeText
        case .selected, .outlined: return AppTheme.primary
        }
    }

    private var background: Color {
        switch style {
        case .neutral: return AppTheme.surfaceInset
        case .system: return Color(red: 243 / 255, green: 156 / 255, blue: 18 / 255).opacity(0.12)
        case .selected: return AppTheme.primarySubtle
        case .outlined: return AppTheme.background
        }
    }

    private var stroke: Color {
        switch style {
        case .neutral: return AppTheme.border
        case .system: return .clear
        case .selected, .outlined: return AppTheme.primary
        }
    }
}

/// "↻ 8 tools": the mark a step that calls tools carries instead of its short line.
struct ToolLoopMark: View {
    let text: String
    var size: CGFloat = 11

    var body: some View {
        HStack(spacing: 3) {
            WebIcon(name: "refresh-icon", size: DSFont.scaledSize(size), color: AgentTileFormat.loopColor)
            Text(text).webText(size, 600, lineHeight: size)
        }
        .foregroundStyle(AgentTileFormat.loopColor)
        .fixedSize()
    }
}

/// One step of the expanded path: its name over its short line (or its tool loop), with
/// its type's accent down the left edge. A For each or Parallel chip is drawn stacked.
struct AgentStepChipView: View {
    let chip: AgentPath.Chip
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var stacked: Bool { chip.kind == .forEach || chip.kind == .parallel }

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            WebTruncatedLine(chip.title)
                .webText(12, 500)
                .foregroundStyle(chip.kind == .folded ? AppTheme.textMuted : AppTheme.textPrimary)
            detail
        }
        .padding(.leading, 6)
        .padding(.trailing, 5)
        // Larger text wraps the name and grows the chip, which keeps its lines off the edges.
        .padding(.vertical, dynamicTypeSize.isLargerThanDefault ? 6 : 0)
        .webFrame(width: 200, height: 40, alignment: .leading)
        .background(chip.kind == .folded ? AppTheme.background : AppTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .overlay(alignment: .leading) {
            if chip.kind != .folded {
                UnevenRoundedRectangle(topLeadingRadius: 6, bottomLeadingRadius: 6)
                    .fill(AgentTileFormat.accent(chip.kind))
                    .frame(width: 3)
            }
        }
        .overlay {
            RoundedRectangle(cornerRadius: 6)
                .strokeBorder(AppTheme.border, style: StrokeStyle(lineWidth: 1, dash: chip.kind == .folded ? [3, 2] : []))
        }
        .background(alignment: .topLeading) {
            if stacked {
                RoundedRectangle(cornerRadius: 6)
                    .fill(AppTheme.surface)
                    .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(AppTheme.border, lineWidth: 1))
                    .offset(x: 3, y: 3)
            }
        }
        .padding(.trailing, stacked ? 3 : 0)
        .padding(.bottom, stacked ? 3 : 0)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("agent-step-\(chip.id)")
    }

    @ViewBuilder
    private var detail: some View {
        if chip.kind == .folded {
            if chip.hiddenToolSteps > 0 { ToolLoopMark(text: String(chip.hiddenToolSteps), size: 10.5) }
        } else if chip.kind == .llm && chip.callsTools {
            ToolLoopMark(text: chip.toolCount.map { L("agentsPage.agentTile.toolCount", ["count": $0]) }
                ?? L("agentsPage.agentTile.toolsUnlisted"), size: 10.5)
        } else {
            HStack(spacing: 3) {
                Text(chip.line)
                    .webText(10.5)
                    .foregroundStyle(AppTheme.textMuted)
                    .webLineLimit(1)
                if chip.callsTools { ToolLoopMark(text: "", size: 10.5) }
            }
        }
    }
}

/// The tool chips under the path: the first three, then "+N" to reveal the rest in place.
struct AgentToolChips: View {
    let chips: [AgentPath.ToolChip]
    let agentId: String

    @State private var showsAll = false
    private static let collapsedCount = 3

    var body: some View {
        let hidden = chips.count - Self.collapsedCount
        let shown = showsAll || hidden <= 0 ? chips : Array(chips.prefix(Self.collapsedCount))
        WrappingHStack(spacing: 5, lineSpacing: 5) {
            Text(L("agentsPage.agentTile.toolsLabel"))
                .webText(11)
                .foregroundStyle(AppTheme.textMuted)
                .frame(minHeight: 21.2)
            ForEach(shown) { chip in
                Text(chip.label)
                    .webText(11.2, 500, lineHeight: 11.2)
                    .kerning(0.224)
                    .foregroundStyle(AppTheme.textMuted)
                    .webTextAccessibilityFrame()
                    .padding(.horizontal, 9.6)
                    .padding(.vertical, 5)
                    .frame(minHeight: 21.2)
                    .background(AppTheme.surfaceInset)
                    .clipShape(Capsule())
                    .overlay(Capsule().strokeBorder(AppTheme.border, lineWidth: 1))
                    .fixedSize()
            }
            if hidden > 0 {
                Button { withAnimation(.easeOut(duration: 0.2)) { showsAll.toggle() } } label: {
                    Text(showsAll ? L("agentsPage.agentTile.showLess") : L("agentsPage.agentTile.moreTools", ["more": hidden]))
                        .webText(11.2, 500, lineHeight: 11.2)
                        .kerning(0.224)
                        .foregroundStyle(AppTheme.textMuted)
                        .padding(.horizontal, 9.6)
                        .padding(.vertical, 5)
                        .frame(minHeight: 21.2)
                        .overlay(Capsule().strokeBorder(AppTheme.border, style: StrokeStyle(lineWidth: 1, dash: [3, 2])))
                        .fixedSize()
                }
                .buttonStyle(WebPressStyle())
                .accessibilityLabel(showsAll ? L("agentsPage.agentTile.showLess") : L("agentsPage.agentTile.moreToolsAriaLabel", ["more": hidden]))
                .accessibilityIdentifier("agent-tools-more-\(agentId)")
            }
        }
    }
}

/// A row of views that wraps onto more lines when it runs out of width.
struct WrappingHStack: Layout {
    var spacing: CGFloat
    var lineSpacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
        let height = rows.map(\.height).reduce(0, +) + lineSpacing * CGFloat(max(rows.count - 1, 0))
        let width = rows.map(\.width).max() ?? 0
        return CGSize(width: proposal.width ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(width: bounds.width, subviews: subviews) {
            var x = bounds.minX
            for index in row.indices {
                let size = subviews[index].sizeThatFits(.unspecified)
                subviews[index].place(at: CGPoint(x: x, y: y + (row.height - size.height) / 2), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height + lineSpacing
        }
    }

    private struct Row { var indices: [Int] = []; var width: CGFloat = 0; var height: CGFloat = 0 }

    private func arrange(width: CGFloat, subviews: Subviews) -> [Row] {
        var rows: [Row] = [Row()]
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(.unspecified)
            let extra = rows[rows.count - 1].indices.isEmpty ? size.width : spacing + size.width
            if rows[rows.count - 1].width + extra > width, !rows[rows.count - 1].indices.isEmpty {
                rows.append(Row())
            }
            let added = rows[rows.count - 1].indices.isEmpty ? size.width : spacing + size.width
            rows[rows.count - 1].indices.append(index)
            rows[rows.count - 1].width += added
            rows[rows.count - 1].height = max(rows[rows.count - 1].height, size.height)
        }
        return rows
    }
}

/// An agent on the phone's agents list. Collapsed: badges, name, who made it, the path on one
/// line and how often it's used. Tapping it opens the path as a column of step chips, the tool
/// loop line and the tools. Editing happens on a desktop: the header's details sheet links there.
struct AgentTileView: View {
    let agent: Agent
    let path: AgentPath
    let createdBy: String
    let isEffectiveDefault: Bool
    let isSelected: Bool
    let isExpanded: Bool
    let onToggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            badges
            title
            Button(action: onToggle) { summary }
                .buttonStyle(WebPressStyle())
                .padding(.vertical, -15)
                .accessibilityLabel(L(isExpanded ? "agentsPage.agentTile.collapseAriaLabel" : "agentsPage.agentTile.expandAriaLabel", ["name": agent.name]))
                .accessibilityValue(path.summaryLine)
                .accessibilityIdentifier("agent-tile-toggle-\(agent.graphId)")
            if isExpanded {
                steps
                if !path.toolChips.isEmpty {
                    AgentToolChips(chips: path.toolChips, agentId: agent.graphId)
                }
            }
            footer
        }
        .padding(.top, 12)
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .padding(.bottom, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(isSelected ? AppTheme.primary : AppTheme.border, lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: 12))
        .onTapGesture(perform: onToggle)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-tile-\(agent.graphId)")
    }

    private var badges: some View {
        WrappingHStack(spacing: 6, lineSpacing: 6) {
            TileBadge(text: L(agent.resolvedCategory.labelKey).lowercased(), style: .neutral)
            if agent.isSystem == true { TileBadge(text: L("agentsPage.agentCard.systemBadge"), style: .system) }
            if isEffectiveDefault { TileBadge(text: L("agentsPage.agentCard.defaultBadge"), style: .selected) }
            if agent.isTemplate == true { TileBadge(text: L("agentsPage.agentTile.templateBadge"), style: .outlined) }
        }
    }

    private var title: some View {
        HStack(spacing: 10) {
            EmojiIcon(text: "🤖", size: 23, advance: 23, lineHeight: 23)
            VStack(alignment: .leading, spacing: 2) {
                WebTruncatedLine(agent.name)
                    .webText(17, 600)
                    .foregroundStyle(AppTheme.textPrimary)
                Text(L("agentsPage.agentTile.createdBy", ["name": createdBy]))
                    .webText(12)
                    .foregroundStyle(AppTheme.textMuted)
                    .webLineLimit(1)
            }
        }
    }

    /// "Memory → Agent ↻8 → End" on one line, the arrows and End muted, the loop marks red. The
    /// pieces are `verbatim`: joined text has no clean label of its own, so it would carry the
    /// invisible break characters `Text(String)` adds, and Apple's audit reports such text as clipped.
    private var summaryText: Text {
        var text = Text(verbatim: "")
        for (index, chip) in path.chips.enumerated() {
            if index > 0 { text = text + Text(verbatim: " → ").foregroundColor(AppTheme.textMuted) }
            text = text + Text(verbatim: chip.title).foregroundColor(chip.kind == .folded ? AppTheme.textMuted : AppTheme.textPrimary)
            if chip.kind == .llm, chip.callsTools {
                let mark = Text(verbatim: " ") + Text(AgentTileFormat.inlineLoopIcon(size: DSFont.scaledSize(11))).baselineOffset(-1)
                    + Text(verbatim: chip.toolCount.map(String.init) ?? "").font(DSFont.roboto(11, 600))
                text = text + mark.foregroundColor(AgentTileFormat.loopColor)
            }
        }
        let end = Text(verbatim: L("agentsPage.agentTile.end")).foregroundColor(AppTheme.textMuted)
        return path.chips.isEmpty ? end : text + Text(verbatim: " → ").foregroundColor(AppTheme.textMuted) + end
    }

    private var summary: some View {
        HStack(spacing: 6) {
            summaryText
                .webText(13, 500)
                .webLineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
            WebIcon(name: "alt-arrow-right", size: 14, color: AppTheme.textMuted)
                .rotationEffect(.degrees(isExpanded ? -90 : 90))
        }
        .padding(.vertical, 15)
        .contentShape(Rectangle())
    }

    private var steps: some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(path.chips) { chip in
                    AgentStepChipView(chip: chip)
                    arrow
                }
                Text(L("agentsPage.agentTile.end").uppercased())
                    .webText(9.5, 700, lineHeight: 9.5)
                    .kerning(0.38)
                    .foregroundStyle(AppTheme.textPrimary)
                    .webTextAccessibilityFrame()
                    .frame(width: DSFont.scaledSize(34), height: DSFont.scaledSize(30))
                    .background(AppTheme.surfaceInset)
                    .clipShape(Capsule())
                    .overlay(Capsule().strokeBorder(AppTheme.textPrimary, lineWidth: 2))
            }
            if path.callsTools {
                HStack(spacing: 6) {
                    WebIcon(name: "refresh-icon", size: DSFont.scaledSize(11), color: AgentTileFormat.loopColor)
                    Text(L("agentsPage.agentTile.loopLine", ["rounds": path.maxRounds]))
                        .webText(11)
                        .foregroundStyle(AppTheme.textMuted)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppTheme.background)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(AppTheme.border, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-tile-steps-\(agent.graphId)")
    }

    private var arrow: some View {
        WebIcon(name: "alt-arrow-right", size: 12, color: AppTheme.textMuted)
            .rotationEffect(.degrees(90))
            .frame(width: 200)
            .padding(.vertical, 1)
    }

    private var footer: some View {
        WebSplitRow(spacing: 8) {
            Text(AgentTileFormat.usageLine(steps: path.stepCount, uses: agent.usageCount ?? 0))
                .accessibilityIdentifier("agent-tile-usage-\(agent.graphId)")
        } trailing: {
            if let lastUsed = ServerDate.parse(agent.lastUsedAt) {
                Text(L("agentsPage.agentTile.lastUsed", ["date": AgentTileFormat.shortDate(lastUsed)]))
            }
        }
        .webText(12)
        .foregroundStyle(AppTheme.textMuted)
        .webLineLimit(1)
    }
}

/// The header's three dots: the picked agent's details, and the link to edit or try it on a
/// desktop. Copy puts the link on the pasteboard; Use in chat picks the agent for chats.
struct AgentDetailsSheet: View {
    @Environment(\.windowHeight) private var windowHeight
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let agent: Agent
    let path: AgentPath
    let createdBy: String
    let onUseInChat: (() -> Void)?
    /// Opens the agent in the editor (read-only for a System agent).
    var onEdit: (() -> Void)?
    let onClose: () -> Void

    @State private var copied = false
    @State private var contentHeight: CGFloat = 0

    private var url: String { AgentDesktopNoticeView.desktopURL(graphId: agent.graphId) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                header
                if let onEdit {
                    PillButton(
                        label: L(agent.isSystem == true ? "agentsPage.detailsSheet.viewSteps" : "agentsPage.detailsSheet.editSteps"),
                        icon: "edit", size: .lg, fullWidth: true, minWidth: nil, action: onEdit
                    )
                    .accessibilityIdentifier("agent-details-edit")
                }
                SidebarWidget(title: L("agentsPage.detailsSheet.title"), icon: "info", bodyInsets: EdgeInsets(top: 2, leading: 12, bottom: 8, trailing: 12)) {
                    details
                }
                SidebarWidget(title: L("agentsPage.detailsSheet.desktopTitle"), icon: "laptop", bodyInsets: EdgeInsets(top: 4, leading: 12, bottom: 14, trailing: 12)) {
                    desktop
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 12)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .padding(.top, 18)
        .background(AppTheme.background)
        .presentationDetents([detent])
        .presentationDragIndicator(.visible)
        .presentationBackground(AppTheme.background)
        .presentationCornerRadius(16)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-details-sheet")
    }

    private var detent: PresentationDetent {
        guard contentHeight > 0 else { return .medium }
        let wanted = contentHeight + 18
        return .height(windowHeight > 0 ? min(wanted, windowHeight * 0.9) : wanted)
    }

    private var header: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                WebTruncatedLine(agent.name)
                    .webText(17, 600)
                    .foregroundStyle(AppTheme.textPrimary)
                    .webTextAccessibilityFrame()
                Text(L("agentsPage.agentTile.createdBy", ["name": createdBy]))
                    .webText(12.5)
                    .foregroundStyle(AppTheme.textMuted)
                    .webTextAccessibilityFrame()
            }
            Spacer(minLength: 0)
            Button(action: onClose) {
                WebIcon(name: "close", size: 22, color: AppTheme.textPrimary)
                    .frame(width: 40, height: 40)
                    .background(AppTheme.overlayHover)
                    .clipShape(Circle())
            }
            .buttonStyle(WebPressStyle())
            .accessibilityLabel(L("agentsPage.detailsSheet.close"))
            .accessibilityIdentifier("agent-details-close")
        }
        .padding(.horizontal, 4)
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 0) {
            row(L("agentsPage.detailsSheet.graphId"), agent.graphId, mono: true)
            row(L("agentsPage.detailsSheet.created"), ServerDate.parse(agent.createdAt).map(ServerDate.dateOnly) ?? "—")
            row(L("agentsPage.detailsSheet.lastUpdated"), ServerDate.parse(agent.updatedAt).map(ServerDate.dateOnly) ?? "—")
            row(L("agentsPage.detailsSheet.lastUsed"), ServerDate.parse(agent.lastUsedAt).map(AgentTileFormat.dateAndTime) ?? L("agentsPage.detailsSheet.never"))
            row(L("agentsPage.detailsSheet.timesUsed"), AgentTileFormat.number(agent.usageCount ?? 0))
            row(L("agentsPage.detailsSheet.steps"), String(path.stepCount))
            row(L("agentsPage.detailsSheet.maxRounds"), String(agent.maxIterations))
            row(L("agentsPage.detailsSheet.helpers"), String(path.helperCount))
            Text(L("agentsPage.detailsSheet.testRunsNote"))
                .webText(11)
                .foregroundStyle(AppTheme.textMuted)
                .padding(.top, 6)
        }
    }

    private func row(_ label: String, _ value: String, mono: Bool = false) -> some View {
        WebSplitRow(alignment: .firstTextBaseline, spacing: 12, trailingLines: .trailing) {
            Text(label)
                .webText(12)
                .foregroundStyle(AppTheme.textMuted)
                .webTextAccessibilityFrame()
        } trailing: {
            Text(verbatim: value)
                .font(mono ? DSFont.mono(11) : DSFont.roboto(12, 500))
                .foregroundStyle(AppTheme.textPrimary)
                .textSelection(.enabled)
        }
        .padding(.vertical, 6)
        // VoiceOver reads a row as its label and value together. A selectable value on its own is
        // a control the size of a short word; as part of the row it's the row's height.
        .accessibilityElement(children: .combine)
        .contentShape(.accessibility, Rectangle())
        .overlay(alignment: .bottom) { Rectangle().fill(AppTheme.border).frame(height: 1) }
    }

    private var desktop: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(L(onEdit == nil ? "agentsPage.detailsSheet.desktopBody" : "agentsPage.detailsSheet.desktopBodyTryIt"))
                .webText(13.5, lineHeight: 19.6)
                .foregroundStyle(AppTheme.textPrimary)
            Text(verbatim: url)
                .font(DSFont.mono(12.5))
                .foregroundStyle(AppTheme.textPrimary)
                .textSelection(.enabled)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AppTheme.surfaceInset)
                .clipShape(RoundedRectangle(cornerRadius: 6))
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(AppTheme.border, lineWidth: 1))
                .accessibilityLabel(L("agentsPage.detailsSheet.link"))
                .accessibilityValue(url)
                .accessibilityIdentifier("agent-details-url")
            // At the accessibility sizes the two buttons go one above the other: side by side, their
            // labels wrap a word a line.
            let buttons = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
            buttons {
                PillButton(
                    label: L(copied ? "common.copyToClipboard.copied" : "common.copyToClipboard.copy"),
                    style: .secondary, size: .lg, fullWidth: true, minWidth: nil
                ) {
                    UIPasteboard.general.string = url // nosemgrep: ios-pasteboard-general -- the agent's web address, to open on the person's computer through Universal Clipboard; it holds no content (UA-712)
                    copied = true
                }
                .accessibilityIdentifier("agent-details-copy")
                // A Code agent runs only on the Mac app's Build page, so it never goes to a chat.
                if agent.resolvedCategory != .code {
                    PillButton(
                        label: L("agentsPage.detailsSheet.useInChat"), icon: "chat-bubble",
                        size: .lg, disabled: onUseInChat == nil, fullWidth: true, minWidth: nil
                    ) { onUseInChat?() }
                        .accessibilityIdentifier("agent-details-use-in-chat")
                }
            }
            .task(id: copied) {
                guard copied else { return }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                if !Task.isCancelled { copied = false }
            }
        }
    }
}
