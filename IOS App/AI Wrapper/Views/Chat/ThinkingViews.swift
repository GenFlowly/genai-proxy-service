import SwiftUI

/// The run as its steps (ThinkingStory.tsx): one row per step the agent ran, each opening to
/// what it was asked and what it answered, with its tool calls round by round. A running step
/// opens by itself; the steps still to come show dimmed.
struct ThinkingStory: View {
    let run: ThinkingRun
    let view: ActivityView
    var texts: StepTextsById?
    var onNeedTexts: (() -> Void)?
    var onOpenReader: (Int, ReaderPart) -> Void
    var onShowEvidence: (String) -> Void
    var focusedStepId: String?

    @State private var opened: [String: Bool] = [:]
    @State private var answeredOpen = false

    private var done: Bool { view.status != .live }

    private func isOpen(_ row: ThinkingRow) -> Bool {
        #if DEBUG
        if UserDefaults.standard.string(forKey: "activitySteps") == "open" { return opened[row.id] ?? true }
        #endif
        return opened[row.id] ?? (row.status == .running || focused(row))
    }

    private func focused(_ row: ThinkingRow) -> Bool {
        guard let focusedStepId else { return false }
        return row.rounds.contains { $0.stepId == focusedStepId }
    }

    var body: some View {
        let rows = run.rows
        let pending = done ? [] : run.pending
        let showAnswered = done || view.answering
        let marks = view.rounds.map { Dictionary($0.marks.map { ($0.round, $0) }, uniquingKeysWith: { first, _ in first }) }
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                StepRowView(
                    row: row,
                    isLast: index == rows.count - 1 && pending.isEmpty && !showAnswered,
                    texts: texts,
                    answering: view.answering,
                    open: isOpen(row),
                    focused: focused(row),
                    marks: marks,
                    evidenceCount: { stepId in view.evidence.first { $0.stepId == stepId }?.found ?? 0 },
                    onToggle: {
                        let next = !isOpen(row)
                        opened[row.id] = next
                        if next { onNeedTexts?() }
                    },
                    onReader: { part in
                        onNeedTexts?()
                        onOpenReader(index, part)
                    },
                    onShowEvidence: onShowEvidence
                )
            }
            ForEach(Array(pending.enumerated()), id: \.element.node) { index, step in
                HStack(alignment: .top, spacing: 10) {
                    VStack(spacing: 0) {
                        StepDot(status: nil, color: AppTheme.nodeColor(kind: step.kind, nodeType: nil))
                        if index < pending.count - 1 || showAnswered { RailLine() }
                    }
                    .frame(width: 20)
                    .frame(maxHeight: .infinity, alignment: .top)
                    Text(step.name)
                        .webText(15, 500, lineHeight: 22)
                        .foregroundStyle(AppTheme.textMuted)
                        .opacity(0.7)
                        .webLineLimit(1)
                        .frame(maxWidth: .infinity, minHeight: 22, alignment: .leading)
                        .padding(.bottom, 14)
                }
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("thinking-pending")
            }
            if showAnswered {
                AnsweredRow(view: view, attachments: ActivityFormat.attachmentCount(run), open: answeredOpen) { answeredOpen.toggle() }
            }
            if rows.isEmpty && !done {
                Text(L("conversation.activity.steps.starting"))
                    .webText(13, lineHeight: 18)
                    .foregroundStyle(AppTheme.textMuted)
            }
        }
        .accessibilityIdentifier("activity-story")
    }
}

// MARK: - Rail

private struct RailLine: View {
    var body: some View {
        Rectangle().fill(AppTheme.border).frame(width: 2).frame(maxHeight: .infinity).padding(.vertical, 3)
    }
}

/// The step's status in its node type's color: a pulse while it runs, a check when done, a cross
/// when it failed, empty when stopped, dashed while still to come (`status == nil`).
private struct StepDot: View {
    let status: ActivityStepStatus?
    let color: Color

    var body: some View {
        ZStack {
            if status == nil {
                Circle().strokeBorder(color, style: StrokeStyle(lineWidth: 1, dash: [3, 2])).opacity(0.6)
            } else {
                Circle().fill(color.opacity(0.14))
                Circle().strokeBorder(color, lineWidth: 1)
            }
            switch status {
            case .running: PulseDot(size: 8, color: color)
            case .failed: WebIcon(name: "close", size: 11, color: AppTheme.danger)
            case .done: CheckMark(size: 11, lineWidth: 3).foregroundStyle(AppTheme.success)
            default: EmptyView()
            }
        }
        .frame(width: 18, height: 18)
        .padding(.top, 2)
        .accessibilityHidden(true)
    }
}

// MARK: - One step

private struct StepRowView: View {
    let row: ThinkingRow
    let isLast: Bool
    let texts: StepTextsById?
    let answering: Bool
    let open: Bool
    let focused: Bool
    let marks: [Int: ActivityRoundMark]?
    let evidenceCount: (String) -> Int
    let onToggle: () -> Void
    let onReader: (ReaderPart) -> Void
    let onShowEvidence: (String) -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var looped: Bool {
        row.rounds.count > 1 || row.rounds.contains { !$0.calls.isEmpty || $0.outcome == "tool_calls" }
    }

    /// A coding step with nothing to show yet (no event, answer or usage) can't be opened.
    private var canOpen: Bool {
        guard row.kind == "coding" else { return true }
        return row.coding.map(StepCodingDetail.hasContent) ?? false
    }

    private var showing: Bool { open && canOpen }

    var body: some View {
        let color = AppTheme.nodeColor(kind: row.kind, nodeType: row.nodeType)
        HStack(alignment: .top, spacing: 10) {
            VStack(spacing: 0) {
                StepDot(status: row.status, color: color)
                if !isLast { RailLine() }
            }
            .frame(width: 20)
            .frame(maxHeight: .infinity, alignment: .top)
            VStack(alignment: .leading, spacing: 10) {
                Button(action: onToggle) { head }
                    .buttonStyle(.plain)
                    .disabled(!canOpen)
                    .accessibilityIdentifier("thinking-step-toggle")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityValue(canOpen ? L(showing ? "conversation.activity.header.hide" : "conversation.activity.header.show") : "")
                if showing { detail.accessibilityIdentifier("thinking-step-detail") }
            }
            .padding(.bottom, showing ? 22 : 14)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .fixedSize(horizontal: false, vertical: true)
        .background(focused ? AppTheme.primarySubtle : Color.clear)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .animation(.easeInOut(duration: 0.6), value: focused)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("thinking-step")
    }

    private var head: some View {
        let time = ActivityFormat.duration(row.durationMs)
        let title = Text(ActivityFormat.rowTitle(row) + " ")
            .font(DSFont.roboto(showing ? 16 : 15, showing ? 600 : 500))
            .foregroundColor(AppTheme.textPrimary)
        let summary = Text("· " + ActivityFormat.rowSummary(row, texts))
            .font(DSFont.roboto(14))
            .foregroundColor(AppTheme.textMuted)
        return HStack(alignment: .center, spacing: 8) {
            (title + summary)
                .webText(showing ? 16 : 15, lineHeight: 22)
                // Folded, one line as the web cuts it; larger text wraps it instead (`webLineLimit`).
                .lineLimit(showing || dynamicTypeSize.isLargerThanDefault ? nil : 1)
                .truncationMode(.tail)
                .multilineTextAlignment(.leading)
                .webTextAccessibilityFrame()
                .accessibilityIdentifier("thinking-step-head")
                .frame(maxWidth: .infinity, alignment: .leading)
            if row.status == .failed {
                Text(L("conversation.activity.status.failed")).webText(13).foregroundStyle(AppTheme.danger)
                    .webTextAccessibilityFrame()
            }
            if !time.isEmpty {
                Text(time).webText(13).monospacedDigit()
                    .foregroundStyle(row.status == .running ? AppTheme.textPrimary : AppTheme.textMuted)
                    .webTextAccessibilityFrame()
                    .fixedSize()
            }
            if canOpen { Chevron(expanded: open) }
        }
        .frame(minHeight: 22)
        .contentShape(Rectangle())
        // The texts declare their line boxes, so the row declares its whole box: the button's
        // frame is the union of the shapes its contents declare.
        .contentShape(.accessibility, Rectangle())
    }

    @ViewBuilder private var detail: some View {
        VStack(alignment: .leading, spacing: 16) {
            if row.kind == "memory" {
                StepMemoryDetail(row: row)
            } else if row.kind == "approval" {
                StepApprovalDetail(row: row)
            } else if row.kind == "coding", let coding = row.coding {
                StepCodingDetail(coding: coding)
            } else {
                PromptSection(row: row, texts: texts) { onReader(.prompt) }
                if looped {
                    ForEach(Array(row.rounds.enumerated()), id: \.element.id) { index, round in
                        RoundBlock(row: row, round: round, index: index, mark: marks?[round.round ?? index + 1],
                                   evidenceCount: evidenceCount, onShowEvidence: onShowEvidence)
                    }
                }
                if row.last.outcome != "tool_calls" || row.last.status != .done {
                    ResponseSection(row: row, texts: texts, answering: answering) { onReader(.response) }
                }
            }
        }
        .padding(.top, 4)
    }
}

// MARK: - Shared pieces

/// `.label`: Roboto 12/16 600, uppercase, 0.06em, muted, with its chips and an action beside it.
/// A flex row centering its items: 16pt tall alone, 20pt when a chip sits beside it.
struct SectionLabel<Trailing: View>: View {
    let text: String
    var chips: [(key: String, label: String, to: Bool)] = []
    var note: String?
    @ViewBuilder var trailing: () -> Trailing

    /// Above and below the text and note: centered on a 20pt chip, nothing without one.
    static func textPadding(hasChips: Bool) -> CGFloat { hasChips ? 2 : 0 }

    var body: some View {
        let padding = Self.textPadding(hasChips: !chips.isEmpty)
        HStack(alignment: .top, spacing: 6) {
            FlowLayout(spacing: 6, lineSpacing: 6) {
                Text(text.uppercased())
                    .webText(12, 600, lineHeight: 16)
                    .kerning(0.72)
                    .foregroundStyle(AppTheme.textMuted)
                    .padding(.vertical, padding)
                if let note {
                    Text(note).webText(12, lineHeight: 16).foregroundStyle(AppTheme.textMuted).padding(.vertical, padding)
                }
                ForEach(chips, id: \.key) { chip in
                    PanelChip(text: chip.label, to: chip.to)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing()
        }
    }
}

extension SectionLabel where Trailing == EmptyView {
    init(text: String, chips: [(key: String, label: String, to: Bool)] = [], note: String? = nil) {
        self.init(text: text, chips: chips, note: note) { EmptyView() }
    }
}

private struct PanelChip: View {
    let text: String
    var to = false

    var body: some View {
        Text(text)
            .webText(12, 500, lineHeight: 16)
            .foregroundStyle(to ? AppTheme.primary : AppTheme.textPrimary)
            .padding(.horizontal, 9)
            .padding(.vertical, 2)
            .background(to ? AppTheme.primarySubtle : AppTheme.surfaceInset)
            .clipShape(Capsule())
    }
}

/// `.prose`: the reading face at 17/28.
private struct Prose: View {
    let text: String
    var lines: Int?
    var italic = false
    var size: CGFloat = 17
    var lineHeight: CGFloat = 28

    var body: some View {
        Text(text)
            .webText(serif: size, lineHeight: lineHeight, italic: italic)
            .foregroundStyle(AppTheme.textPrimary)
            .lineLimit(lines)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
    }
}

private struct Muted: View {
    let text: String
    var secondary = false

    var body: some View {
        Text(text)
            .webText(13, lineHeight: 18)
            .foregroundStyle(secondary ? AppTheme.textSecondary : AppTheme.textMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
    }
}

private struct PanelLink: View {
    let text: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(text).webText(13, lineHeight: 18).foregroundStyle(AppTheme.primary)
        }
        .buttonStyle(.plain)
    }
}

private struct ErrorBox: View {
    let text: String

    var body: some View {
        Text(text)
            .webText(14, lineHeight: 20)
            .foregroundStyle(AppTheme.danger)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.danger, lineWidth: 1))
    }
}

/// A step's text as the response reads: markdown in the reading face with the panel's spacing and
/// code size, cut at `maxLines`.
struct PanelMarkdown: View {
    let text: String
    var maxLines: Int?

    static let options = MarkdownParser.Options(reader: true, panel: true)

    var body: some View {
        if let maxLines {
            MarkdownView(text: text, options: Self.options)
                .frame(maxHeight: CGFloat(maxLines) * DSFont.scaledSize(28), alignment: .top)
                .clipped()
        } else {
            MarkdownView(text: text, options: Self.options)
        }
    }
}

// MARK: - Prompt

private struct PromptSection: View {
    let row: ThinkingRow
    let texts: StepTextsById?
    let onReader: () -> Void

    @State private var system = false

    var body: some View {
        let first = row.rounds[0]
        let text = ActivityFormat.promptText(row, texts)
        let prompt = first.prompt
        if text != nil || prompt != nil {
            let chips = (prompt?.inputs ?? []).map { (key: "\($0.from):\($0.node ?? $0.key)", label: ActivityFormat.inputChip($0), to: false) }
                + ((prompt?.history ?? 0) > 0 ? [(key: "history", label: L("conversation.activity.steps.chipHistory"), to: false)] : [])
            let length = text?.utf16.count ?? 0
            let preview = text.map { ActivityFormat.promptPreview($0, inputs: prompt?.inputs ?? []) }
            let cut = (prompt?.chars.map { text != nil && $0 > length } ?? false)
                || preview?.folded == true
                || (text?.components(separatedBy: "\n").count ?? 0) > 3
                || length > 220
            VStack(alignment: .leading, spacing: 6) {
                SectionLabel(text: L("conversation.activity.evidence.prompt"), chips: chips)
                if let prose = preview?.prose, !prose.isEmpty { Prose(text: prose, lines: 3) }
                if preview?.plus != nil || cut {
                    FlowLayout(spacing: 10, lineSpacing: 4) {
                        if let plus = preview?.plus {
                            Text(plus).webText(14, lineHeight: 20).foregroundStyle(AppTheme.textSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if cut {
                            PanelLink(text: L("conversation.activity.steps.showAll"), action: onReader)
                                .padding(.vertical, 1)
                        }
                    }
                    .padding(.top, 4)
                }
                if let whole = texts?[first.stepId]?.system {
                    Button { system.toggle() } label: {
                        HStack(spacing: 6) {
                            Chevron(expanded: system)
                            Text(L("conversation.activity.steps.instructions")).webText(13, lineHeight: 18)
                                .foregroundStyle(AppTheme.textMuted)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(system ? [.isSelected, .isButton] : .isButton)
                    if system { Prose(text: whole, lines: 12) }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("step-prompt")
        }
    }
}

// MARK: - Response

private struct ResponseSection: View {
    let row: ThinkingRow
    let texts: StepTextsById?
    let answering: Bool
    let onReader: () -> Void

    var body: some View {
        let last = row.last
        let text = ActivityFormat.responseText(row, texts)
        let running = last.status == .running
        let whole = texts?[last.stepId]?.response != nil
        let value = running
            ? responseFields(last.liveText?.text, row.fields, partial: true)
            : responseFields(text, row.fields, partial: !whole || last.status != .done)
        // The log keeps an excerpt: a value parsed from it is only the start.
        let cut = !running && !whole && text != nil && value != nil
            && ((last.response?.chars ?? 0) > (text?.utf16.count ?? 0) || responseFields(text, row.fields) == nil)
        let answered = last.outcome == "answer" || last.outcome == "structured"
        var chips = row.readers.map { (key: "to:\($0.node)", label: L("conversation.activity.steps.chipTo", ["name": $0.name]), to: true) }
        if answered && row.readers.isEmpty {
            chips.append((key: "answer", label: L("conversation.activity.steps.chipTheResponse"), to: true))
        }
        if let saves = row.saves, saves != "generated_response" {
            chips.append((key: "saves", label: L("conversation.activity.steps.chipSaved", ["key": saves]), to: true))
        }
        let note: String? = last.status == .stopped ? L("conversation.activity.steps.youStopped")
            : running ? L("conversation.activity.steps.writing") : nil
        let hasContent = last.error != nil || running || value != nil || text != nil || answered || last.outcome == "empty"
        return Group {
            if hasContent {
                VStack(alignment: .leading, spacing: 6) {
                    SectionLabel(text: L("conversation.activity.evidence.response"), chips: chips, note: note) {
                        if let text, !running {
                            Button { UIPasteboard.general.string = text } label: {
                                Text(L("conversation.activity.steps.copy")).webText(13, 500, lineHeight: 16)
                                    .foregroundStyle(AppTheme.primary)
                                    .padding(.vertical, 2)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    content(last: last, text: text, value: value, cut: cut, running: running, answered: answered)
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("step-response")
            }
        }
    }

    @ViewBuilder private func content(last: ThinkingRound, text: String?, value: [(String, JSONValue)]?,
                                      cut: Bool, running: Bool, answered: Bool) -> some View {
        if let error = last.error {
            ErrorBox(text: error)
        } else if running && value == nil {
            (Text(last.liveText?.text ?? "") + Text(" ▍").foregroundColor(AppTheme.primary))
                .webText(serif: 17, lineHeight: 28)
                .foregroundStyle(AppTheme.textPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
        } else if let value {
            StepFieldsView(value: value, fields: row.fields ?? [], limit: 3, onMore: onReader)
            if cut { PanelLink(text: L("conversation.activity.steps.showAll"), action: onReader) }
        } else if let text {
            PanelMarkdown(text: text, maxLines: 12)
            if text.utf16.count > 900 || (last.response?.chars ?? 0) > text.utf16.count {
                PanelLink(text: L("conversation.activity.steps.showAll"), action: onReader)
            }
        } else if answered {
            Muted(text: L(answering ? "conversation.activity.steps.writingBelow" : "conversation.activity.steps.responseBelow"))
        } else if last.outcome == "empty" {
            Muted(text: L("conversation.activity.steps.noResponse"))
        }
    }
}

// MARK: - Rounds

private struct RoundBlock: View {
    let row: ThinkingRow
    let round: ThinkingRound
    let index: Int
    let mark: ActivityRoundMark?
    let evidenceCount: (String) -> Int
    let onShowEvidence: (String) -> Void

    var body: some View {
        let n = round.round ?? index + 1
        let searches = round.calls.filter { $0.view.name == "web_search" }
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 8) {
                Text(ActivityFormat.roundLabel(row, round, index: index).uppercased())
                    .webText(12, 600, lineHeight: 16)
                    .kerning(0.72)
                    .foregroundStyle(AppTheme.textMuted)
                    .fixedSize()
                Text(ActivityFormat.roundWhat(round))
                    .webText(13)
                    .foregroundStyle(AppTheme.textSecondary)
                    .webLineLimit(1)
                    .layoutPriority(1)
                ForEach(ActivityRoundTag.allCases.filter { mark?.tags.contains($0) == true }, id: \.self) { tag in
                    PanelChip(text: L("conversation.activity.round.\(tag.rawValue)"))
                        .webLineLimit(1)
                        .accessibilityIdentifier("activity-round-tag-\(tag.rawValue)")
                }
                Rectangle().fill(AppTheme.border).frame(minWidth: 12, maxWidth: .infinity).frame(height: 1)
                Text(ActivityFormat.duration(round.durationMs)).webText(13).monospacedDigit()
                    .foregroundStyle(AppTheme.textMuted).fixedSize()
            }
            .padding(.top, 4)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("activity-round")
            if index > 0 && round.prompt == nil {
                Muted(text: L("conversation.activity.steps.samePrompt", ["round": n - 1]))
            }
            if let reasoning = round.reasoning, !reasoning.isEmpty {
                Prose(text: "“\(reasoning)”", italic: true)
            }
            ForEach(Array(round.calls.enumerated()), id: \.element.id) { i, call in
                ToolCardView(
                    call: call,
                    onShowEvidence: call.view.sources.isEmpty ? nil : { onShowEvidence(call.stepId) },
                    evidenceCount: i == round.calls.count - 1 ? evidenceCount(call.stepId) : 0
                )
            }
            if let used = round.budgetUsed, let max = round.budgetMax, !searches.isEmpty {
                Muted(text: L("conversation.activity.beat.budget", ["used": used, "max": max]))
            }
            if round.interrupted && round.calls.isEmpty {
                ForEach(round.requests.filter { $0.name == "ask_user" && $0.args?["question"]?.string != nil }, id: \.id) { request in
                    Prose(text: request.args?["question"]?.string ?? "")
                }
                Muted(text: L("conversation.activity.steps.waiting"))
            }
            if let error = round.error, index < row.rounds.count - 1 {
                ErrorBox(text: error)
            }
        }
    }
}

// MARK: - Memory

private struct StepMemoryDetail: View {
    let row: ThinkingRow

    var body: some View {
        if let texts = row.memoryTexts {
            let groups = [
                (L("conversation.activity.evidence.recalledLabel"), texts.recalled),
                (L("conversation.activity.evidence.coreLabel"), texts.core),
            ].filter { !$0.1.isEmpty }
            if groups.isEmpty {
                Muted(text: L("conversation.activity.beat.memoryNone"))
            } else {
                VStack(alignment: .leading, spacing: 16) {
                    ForEach(groups, id: \.0) { label, items in
                        VStack(alignment: .leading, spacing: 6) {
                            SectionLabel(text: label)
                            VStack(alignment: .leading, spacing: 10) {
                                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                                    StepMemoryItem(text: item)
                                }
                            }
                        }
                    }
                }
                .accessibilityIdentifier("activity-memory-texts")
            }
        } else {
            Muted(text: L("conversation.activity.beat.memoryRedacted"))
                .accessibilityIdentifier("activity-memory-redacted")
        }
    }
}

/// One memory in a Memory step, laid out as the web's `li` in a `disc` list whose padding the panel
/// removes: the text 2pt in from the label above it, and the marker hanging in the margin to its left,
/// where Chrome draws an outside disc for its Roboto 14 marker (a 4pt disc, its center 15pt left of
/// the text and 16pt below the item's top) in the muted text color.
struct StepMemoryItem: View {
    let text: String

    /// The `li`'s `padding-left`.
    static let textInset: CGFloat = 2
    static let bulletSize: CGFloat = 4
    /// The disc's center from the item's top-left corner, the label's x.
    static let bulletCenter = CGPoint(x: textInset - 15, y: 16)

    var body: some View {
        Prose(text: text)
            .padding(.leading, Self.textInset)
            .overlay(alignment: .topLeading) {
                Circle()
                    .fill(AppTheme.textMuted)
                    .frame(width: Self.bulletSize, height: Self.bulletSize)
                    .offset(x: Self.bulletCenter.x - Self.bulletSize / 2, y: Self.bulletCenter.y - Self.bulletSize / 2)
                    .accessibilityHidden(true)
            }
    }
}

/// What an Approval step asked, whose response it showed, and the person's answer.
private struct StepApprovalDetail: View {
    let row: ThinkingRow

    var body: some View {
        if let approval = row.approval {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    SectionLabel(text: L("conversation.activity.approval.asked"))
                    Prose(text: approval.question)
                    if !approval.shown.isEmpty {
                        Muted(text: approval.round > 1
                              ? L("conversation.activity.approval.showedRound", ["name": approval.shown, "round": approval.round])
                              : L("conversation.activity.approval.showed", ["name": approval.shown]))
                    }
                }
                VStack(alignment: .leading, spacing: 6) {
                    SectionLabel(text: L("conversation.activity.approval.yourAnswer"))
                    Prose(text: L("conversation.activity.approval.answer.\(approval.outcome)"))
                    if let note = approval.note {
                        Prose(text: "“\(note)”").accessibilityIdentifier("activity-approval-note")
                    }
                    if approval.outcome == "changes", let sentBack = approval.sentBack {
                        Muted(text: L("conversation.activity.approval.sentBack", ["name": sentBack]))
                    }
                    if approval.outcome == "approved" {
                        Muted(text: L("conversation.activity.approval.passedOn"))
                    }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("activity-approval-detail")
        } else {
            Muted(text: L("conversation.activity.approval.waitingDetail"))
        }
    }
}

// MARK: - Coding

/// A coding step opened (CodingDetail): what the agent did, how it ended when that wasn't a finish,
/// its answer, the files it changed and its usage with who it's billed to.
struct StepCodingDetail: View {
    let coding: ThinkingCoding

    /// What the agent did, as its lines show. The CLI says its answer as a last message, then reports
    /// it: it shows once, as the answer. A command's start shows until its finish arrives.
    static func lines(_ coding: ThinkingCoding) -> [ActivityCodingEvent] {
        let answer = coding.answer?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let did = coding.events.filter { e in
            e.type != "usage" && e.type != "final"
                && !(e.type == "message" && !answer.isEmpty && e.text?.trimmingCharacters(in: .whitespacesAndNewlines) == answer)
        }
        return did.enumerated().filter { i, e in
            !(e.type == "command" && e.status == "started"
              && did[(i + 1)...].contains { $0.type == "command" && $0.status != "started" && $0.command == e.command })
        }.map(\.element)
    }

    private static func answer(_ coding: ThinkingCoding) -> String? {
        guard let answer = coding.answer, !answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return answer
    }

    /// Something to show when opened: never an empty space.
    static func hasContent(_ coding: ThinkingCoding) -> Bool {
        !lines(coding).isEmpty || (coding.ending != .finished && coding.ending != .running)
            || answer(coding) != nil || !coding.filesChanged.isEmpty || coding.usage != nil
    }

    var body: some View {
        let lines = Self.lines(coding)
        VStack(alignment: .leading, spacing: 16) {
            if !lines.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    SectionLabel(text: L("conversation.activity.coding.did"))
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(lines, id: \.seq) { CodingEventLine(event: $0) }
                    }
                }
            }
            if coding.ending != .finished && coding.ending != .running {
                Group {
                    if coding.ending == .stopped {
                        Muted(text: L("conversation.activity.coding.stoppedNote"))
                    } else {
                        ErrorBox(text: ActivityFormat.codingError(coding))
                    }
                }
                .accessibilityIdentifier("coding-ending")
            }
            if let answer = Self.answer(coding) {
                VStack(alignment: .leading, spacing: 6) {
                    SectionLabel(text: L("conversation.activity.coding.answer"))
                    PanelMarkdown(text: answer)
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("coding-answer")
            }
            if !coding.filesChanged.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    SectionLabel(text: L("conversation.activity.coding.files"))
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(coding.filesChanged, id: \.path) { file in
                            FlowLayout(spacing: 8, lineSpacing: 4, fillWhenWider: true) {
                                Text(file.path).webText(sfMono: 13, lineHeight: 18).foregroundStyle(AppTheme.textPrimary)
                                Text("+\(file.added)").webText(13).foregroundStyle(AppTheme.success)
                                Text("−\(file.removed)").webText(13).foregroundStyle(AppTheme.danger)
                            }
                        }
                    }
                    if let count = coding.filesChangedCount, count > coding.filesChanged.count {
                        Muted(text: L("conversation.activity.coding.moreFiles", ["count": count - coding.filesChanged.count]))
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("coding-files")
            }
            if let usage = coding.usage {
                VStack(alignment: .leading, spacing: 6) {
                    SectionLabel(text: L("conversation.activity.coding.usage"))
                    Muted(text: ActivityFormat.codingUsage(usage), secondary: true)
                    Muted(text: ActivityFormat.billedTo(coding.agent))
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("coding-usage")
            }
        }
        .padding(.top, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("coding-detail")
    }
}

/// One thing a coding agent did, as a line of the step's detail.
private struct CodingEventLine: View {
    let event: ActivityCodingEvent

    var body: some View {
        switch event.type {
        case "message":
            if let text = event.text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                PanelMarkdown(text: text).accessibilityIdentifier("coding-message")
            }
        case "command":
            // A finished command may carry only its exit code.
            let failed = event.status == "refused" || (event.status != "started" && (event.exitCode ?? 0) != 0)
            let chip = event.status == "started" ? L("conversation.activity.coding.commandRunning")
                : event.status == "refused" ? L("conversation.activity.coding.notAllowed")
                : L("conversation.activity.coding.exit", ["code": event.exitCode ?? 0])
            line(output: event.status != "started" ? event.text : nil) {
                Text("$ " + (event.command ?? "")).webText(sfMono: 13, lineHeight: 18).foregroundStyle(AppTheme.textPrimary)
                CodingChip(text: chip, failed: failed)
            }
            .accessibilityIdentifier("coding-command")
        case "file_read", "file_edit":
            line(output: nil) {
                Text(L(event.type == "file_edit" ? "conversation.activity.coding.edited" : "conversation.activity.coding.read"))
                    .webText(13, lineHeight: 18).foregroundStyle(AppTheme.textSecondary)
                Text(event.path ?? "").webText(sfMono: 13, lineHeight: 18).foregroundStyle(AppTheme.textPrimary)
            }
            .accessibilityIdentifier(event.type == "file_edit" ? "coding-edit" : "coding-read")
        case "tool":
            let mcp = ActivityFormat.mcpParts(event.tool)
            let failed = event.status == "failed" || event.status == "refused"
            line(output: event.text) {
                Text(mcp.map { L("conversation.activity.coding.mcp", ["server": $0.server, "tool": $0.tool]) } ?? event.tool ?? "")
                    .webText(13, lineHeight: 18).foregroundStyle(AppTheme.textSecondary)
                if failed {
                    CodingChip(text: L(event.status == "refused" ? "conversation.activity.coding.notAllowed" : "conversation.activity.steps.failed"),
                               failed: true)
                }
            }
            .accessibilityIdentifier(mcp != nil ? "coding-mcp" : "coding-tool")
        case "error":
            if let text = event.text, !text.isEmpty {
                ErrorBox(text: text).accessibilityIdentifier("coding-error-event")
            }
        default:
            EmptyView()
        }
    }

    /// `.codingLine`: its head (wrapping, 4 between rows and 8 between pieces), then its output.
    private func line<Head: View>(output: String?, @ViewBuilder head: () -> Head) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            FlowLayout(spacing: 8, lineSpacing: 4, fillWhenWider: true) { head() }
                .frame(maxWidth: .infinity, alignment: .leading)
            if let output = output?.trimmingCharacters(in: .whitespacesAndNewlines), !output.isEmpty {
                CodingOutput(text: output)
            }
        }
        .accessibilityElement(children: .contain)
    }
}

/// `.codingChip`: a command's exit code, or why it didn't run.
private struct CodingChip: View {
    let text: String
    let failed: Bool

    var body: some View {
        Text(text)
            .webText(12, lineHeight: 18)
            .foregroundStyle(failed ? AppTheme.danger : AppTheme.textSecondary)
            .webLineLimit(1)
            .padding(.horizontal, 6)
            .background(failed ? AppTheme.danger.opacity(0.12) : AppTheme.overlayHover)
            .clipShape(Capsule())
    }
}

/// `.codingOutput`: what a command or tool printed. On the web it sits in the response card, whose
/// `pre` rule dresses it (14.4 mono, inset fill, a 1pt border, 16/24 padding, 6 corners, 24 below);
/// its 7.5em cap is the whole box, border and padding included, and it scrolls past that.
private struct CodingOutput: View {
    let text: String
    @State private var height: CGFloat = 0

    var body: some View {
        ScrollView(.vertical) {
            Text(text)
                .webText(sfMono: 14.4, lineHeight: 18)
                .foregroundStyle(AppTheme.textSecondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, 16)
                .padding(.horizontal, 24)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: min(height, DSFont.scaledSize(14.4) * 7.5 - 2))
        .padding(1)
        .background(AppTheme.surfaceInset)
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(AppTheme.border, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .padding(.bottom, 24)
    }
}

// MARK: - Answered

private struct AnsweredRow: View {
    let view: ActivityView
    /// Files the run made and attached to the reply.
    let attachments: Int
    let open: Bool
    let onToggle: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let cited = view.beats.compactMap { beat -> [ActivitySourceView]? in
            if case .answer(_, let sources) = beat.kind { return sources }
            return nil
        }.first ?? []
        let sources = view.sourcesFound > 0
            ? L("conversation.activity.steps.cites", ["cited": view.sourcesCited ?? cited.count, "count": view.sourcesFound])
            : !cited.isEmpty ? L("conversation.activity.steps.citesTraining", ["count": cited.count])
            : attachments > 0 ? "" : L("conversation.activity.steps.noSources")
        let summary = [sources, attachments > 0 ? L("conversation.activity.steps.attachments", ["count": attachments]) : ""]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
        HStack(alignment: .top, spacing: 10) {
            StepDot(status: .done, color: AppTheme.success).frame(width: 20)
            VStack(alignment: .leading, spacing: 10) {
                Button(action: onToggle) {
                    HStack(spacing: 8) {
                        (Text(L("conversation.activity.steps.answered") + " ").font(DSFont.roboto(open ? 16 : 15, open ? 600 : 500))
                            .foregroundColor(AppTheme.textPrimary)
                         + Text("· " + summary).font(DSFont.roboto(14)).foregroundColor(AppTheme.textMuted))
                            .webText(open ? 16 : 15, lineHeight: 22)
                            .lineLimit(open || dynamicTypeSize.isLargerThanDefault ? nil : 1)
                            .webTextAccessibilityFrame()
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Chevron(expanded: open)
                    }
                    .frame(minHeight: 22)
                    .contentShape(Rectangle())
                    // The text declares its line boxes, so the row declares its whole box: the
                    // button's frame is the union of the shapes its contents declare.
                    .contentShape(.accessibility, Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("thinking-answered-toggle")
                if open {
                    Group {
                        if cited.isEmpty {
                            Muted(text: L("conversation.activity.steps.noSources"))
                        } else {
                            FlowLayout(spacing: 8, lineSpacing: 8) {
                                ForEach(cited) { source in
                                    SourceLink(destination: source.source.destination) { sourceChip(source) }
                                }
                            }
                            .accessibilityIdentifier("thinking-answered-sources")
                        }
                    }
                    .padding(.top, 4)
                }
            }
            .padding(.bottom, open ? 22 : 14)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("thinking-answered")
    }

    private func sourceChip(_ source: ActivitySourceView) -> some View {
        HStack(spacing: 6) {
            if !source.source.isTraining {
                SiteIcon(url: source.source.url, favicon: source.source.favicon, kindIcon: source.source.kindIcon)
            }
            Text(verbatim: source.answerChipLabel)
                .webText(13, lineHeight: 18)
                .foregroundStyle(AppTheme.textPrimary)
        }
        .padding(.leading, 6)
        .padding(.trailing, 10)
        .padding(.vertical, 4)
        .background(AppTheme.surfaceInset)
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }
}

// MARK: - Tool cards

/// One tool call inside a step (ToolCard.tsx): what the agent looked up, wrote or delegated, and
/// what came back, in the words a reader needs. A thin card with its tool's color on the left edge.
struct ToolCardView: View {
    let call: ThinkingCall
    var onShowEvidence: (() -> Void)?
    var evidenceCount = 0

    private var args: JSONValue? { call.raw?.args }
    private var excerpt: String? { call.view.excerpt ?? call.raw?.resultExcerpt }

    var body: some View {
        let time = ActivityFormat.duration(call.view.durationMs)
        let line = ToolCardFormat.resultLine(call)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(call.view.name).webText(15, 600, lineHeight: 20).foregroundStyle(AppTheme.textPrimary).fixedSize()
                if !line.isEmpty {
                    Text(line).webText(13, lineHeight: 20).foregroundStyle(AppTheme.textMuted).webLineLimit(1)
                }
                Spacer(minLength: 0)
                if !time.isEmpty {
                    Text(time).webText(13, lineHeight: 20).monospacedDigit().foregroundStyle(AppTheme.textMuted).fixedSize()
                }
            }
            if call.view.status == .failed, let error = call.view.error {
                ErrorBox(text: L("conversation.activity.call.failed", ["error": error]))
            } else {
                cardBody
            }
            if let note = call.raw?.asked?.note {
                Text("“\(note)”").webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted)
                    .accessibilityIdentifier("tool-card-asked-note")
            }
        }
        .padding(.leading, 14 + 2)
        .padding(.trailing, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.border, lineWidth: 1))
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: 8, bottomLeadingRadius: 8, style: .circular)
                .fill(AppTheme.lane(call.lane))
                .frame(width: 3)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("tool-card-\(call.view.name)")
    }

    @ViewBuilder private var cardBody: some View {
        switch call.view.name {
        case "web_search", "search_knowledge_base":
            if let query = call.view.query { Prose(text: query, size: 16, lineHeight: 26) }
            if let purpose = call.view.purpose { Muted(text: purpose, secondary: true) }
            CardSources(sources: call.view.sources)
            if let onShowEvidence, evidenceCount > 0 {
                PanelLink(text: L("conversation.activity.beat.moreInEvidence", ["count": evidenceCount]), action: onShowEvidence)
                    .accessibilityIdentifier("activity-show-evidence")
            }
        case "spawn_agent":
            if let purpose = ToolCardFormat.str(args?["purpose"]) { Muted(text: purpose, secondary: true) }
            SubagentNest(call: call)
        case "fs_write", "fs_read":
            if let path = ToolCardFormat.str(args?["path"]) { FileChip(name: path, kind: L("conversation.activity.card.file")) }
            if let preview = call.view.name == "fs_write" ? ToolCardFormat.str(args?["content"]) : call.view.excerpt {
                Prose(text: preview, lines: 3)
            }
        case "fs_list":
            if let excerpt = call.view.excerpt { Muted(text: excerpt, secondary: true) }
        case "generate_pdf", "document":
            let names = call.raw?.artifacts.compactMap { ToolCardFormat.str($0["filename"]) } ?? []
            let shown = names.isEmpty ? [ToolCardFormat.str(args?["filename"]) ?? ToolCardFormat.str(args?["title"]) ?? ""] : names
            ForEach(shown.filter { !$0.isEmpty }, id: \.self) { name in
                FileChip(name: name, kind: L("conversation.activity.card.document"))
            }
            Muted(text: L("conversation.activity.card.attached"), secondary: true)
        case "write_todos":
            TodoList(todos: ToolCardFormat.todos(args))
        case "similarity":
            SimilarityBody(call: call)
        case "ask_user":
            if let question = ToolCardFormat.str(args?["question"]) { Prose(text: question) }
        default:
            let shown = (args?.pairs ?? []).filter { _, value in
                switch value {
                case .null, .array, .object: return false
                case .string(let text): return !text.isEmpty
                default: return true
                }
            }.prefix(4)
            if !shown.isEmpty {
                Muted(text: shown.map { "\($0.0): \(ActivityFormat.plain($0.1))" }.joined(separator: " · "), secondary: true)
            }
            if let excerpt = call.view.excerpt { Prose(text: excerpt, lines: 3) }
        }
    }
}

enum ToolCardFormat {
    static func str(_ value: JSONValue?) -> String? {
        guard let text = value?.string?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        return text
    }

    static func todos(_ args: JSONValue?) -> [TodoItem] {
        (args?["todos"]?.array ?? []).compactMap { item in
            guard let content = item["content"]?.string else { return nil }
            let status = item["status"]?.string
            return TodoItem(content: content, status: status == "completed" || status == "in_progress" ? status! : "pending")
        }
    }

    struct Similarity {
        var threshold: String?
        var model: String?
        var clusters: [[(a: String, b: String, score: Double)]]?
    }

    static func similarity(_ excerpt: String?) -> Similarity? {
        guard let excerpt, let value = JSONValue.parse(excerpt), value.pairs != nil else { return nil }
        let clusters = value["clusters"]?.array?.map { cluster in
            (cluster["pairs"]?.array ?? []).compactMap { pair -> (a: String, b: String, score: Double)? in
                guard let a = pair["a"]?.string, let b = pair["b"]?.string else { return nil }
                return (a, b, pair["score"]?.double ?? 0)
            }
        }
        return Similarity(threshold: value["threshold"].flatMap { $0.isNull ? nil : ActivityFormat.plain($0) },
                          model: value["model"]?.string, clusters: clusters)
    }

    /// A subagent's report, without the "Report from the … subagent:" line the parent reads.
    static func report(_ excerpt: String?) -> String? {
        guard let excerpt else { return nil }
        return excerpt.replacingOccurrences(of: #"^Report from the '[^']*' subagent:\s*"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func resultLine(_ call: ThinkingCall) -> String {
        let view = call.view
        let args = call.raw?.args
        switch view.status {
        case .skipped: return L("conversation.activity.call.skipped")
        case .denied: return L("conversation.activity.call.denied")
        case .running: return L("conversation.activity.call.running")
        case .stopped: return L("conversation.activity.call.stopped")
        default: break
        }
        if let asked = call.raw?.asked {
            return L("conversation.activity.call.askedYou", ["answer": L("conversation.activity.call.asked.\(asked.decision)")])
        }
        let results = (view.resultCount ?? 0) > 0 ? L("conversation.activity.call.results", ["count": view.resultCount ?? 0]) : nil
        switch view.name {
        case "web_search", "search_knowledge_base":
            return results ?? L("conversation.activity.call.noResults")
        case "spawn_agent":
            let details = call.raw?.details
            return [str(details?["subagent"]), str(details?["subagent_model"])].compactMap { $0 }.joined(separator: " · ")
        case "fs_write": return L("conversation.activity.card.wroteFile")
        case "fs_read": return L("conversation.activity.card.readFile")
        case "fs_list": return L("conversation.activity.card.listedFiles")
        case "generate_pdf", "document": return L("conversation.activity.card.madeDocument")
        case "write_todos":
            let list = todos(args)
            return L("conversation.activity.card.todosDone", ["done": list.filter { $0.status == "completed" }.count, "count": list.count])
        case "similarity":
            return similarity(view.excerpt ?? call.raw?.resultExcerpt)?.clusters.map {
                L("conversation.activity.card.clusters", ["count": $0.count])
            } ?? ""
        case "ask_user": return L("conversation.activity.card.askedYou")
        default: return results ?? ""
        }
    }
}

private struct FileChip: View {
    let name: String
    let kind: String

    var body: some View {
        HStack(spacing: 8) {
            Text(kind.uppercased()).webText(11, 600).kerning(0.66).foregroundStyle(AppTheme.textMuted).fixedSize()
            Text(name).webText(14, lineHeight: 18).foregroundStyle(AppTheme.textPrimary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.border, lineWidth: 1))
    }
}

private struct CardSources: View {
    let sources: [ActivitySourceView]

    var body: some View {
        if !sources.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(sources.enumerated()), id: \.element.id) { index, source in
                    HStack(spacing: 8) {
                        SiteIcon(url: source.source.url, favicon: source.source.favicon, training: source.source.isTraining,
                                 kindIcon: source.source.kindIcon)
                        SourceLink(destination: source.source.destination) {
                            Text(source.source.displayTitle)
                                .webText(14, lineHeight: 20)
                                .foregroundStyle(source.cited == false ? AppTheme.textSecondary : AppTheme.textPrimary)
                                .webLineLimit(1)
                                .truncationMode(.tail)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        Text(source.source.kindLabel ?? source.domain).webText(12).foregroundStyle(AppTheme.textMuted).webLineLimit(1)
                            .layoutPriority(-1)
                        if source.cited == true {
                            Text(L("conversation.activity.evidence.citedBadge", ["index": source.source.index]))
                                .webText(12, 600, lineHeight: 16)
                                .foregroundStyle(AppTheme.primary)
                                .padding(.horizontal, 8).padding(.vertical, 2)
                                .background(AppTheme.primarySubtle)
                                .clipShape(Capsule())
                                .fixedSize()
                        }
                    }
                    .padding(.vertical, 6)
                    .overlay(alignment: .top) {
                        if index > 0 { Rectangle().fill(AppTheme.borderSubtle).frame(height: 1) }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier(source.cited == true ? "activity-source-cited" : "activity-source")
                }
            }
        }
    }
}

private struct TodoList: View {
    let todos: [TodoItem]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(todos.enumerated()), id: \.offset) { _, todo in
                HStack(alignment: .top, spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 4)
                            .strokeBorder(todo.status == "completed" ? AppTheme.success
                                          : todo.status == "in_progress" ? AppTheme.primary : AppTheme.textMuted, lineWidth: 1.5)
                        if todo.status == "completed" {
                            CheckMark(size: 10, lineWidth: 3).foregroundStyle(AppTheme.success)
                        }
                    }
                    .frame(width: 16, height: 16)
                    .padding(.top, 3)
                    Text(todo.content)
                        .webText(15, lineHeight: 22)
                        .foregroundStyle(todo.status == "completed" ? AppTheme.textMuted : AppTheme.textPrimary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}

private struct SubagentNest: View {
    let call: ThinkingCall

    var body: some View {
        let trace = call.raw?.details?["subagent_trace"]?.array?.filter { $0.pairs != nil } ?? []
        let prompt = ToolCardFormat.str(call.raw?.args?["prompt"]) ?? trace.first?["prompt"]?.string
        // The trace (author only) holds the whole response; the log keeps the start.
        let report = ToolCardFormat.str(trace.last?["response"]) ?? ToolCardFormat.report(call.view.excerpt ?? call.raw?.resultExcerpt)
        let numbered = trace.filter { $0["round"]?.int != nil }.count
        let rounds = numbered > 0 ? numbered : trace.count
        VStack(alignment: .leading, spacing: 10) {
            if let prompt {
                VStack(alignment: .leading, spacing: 6) {
                    SectionLabel(text: L("conversation.activity.card.itsPrompt"))
                    Prose(text: prompt, lines: 12)
                }
            }
            if trace.count > 1 {
                ForEach(Array(trace.dropLast().enumerated()), id: \.offset) { i, entry in
                    let tools = (entry["calls"]?.array ?? []).compactMap { $0["name"]?.string }
                    if !(entry["calls"]?.array ?? []).isEmpty {
                        Muted(text: L("conversation.activity.card.subagentRound",
                                      ["round": entry["round"]?.int ?? i + 1, "tools": tools.joined(separator: ", ")]))
                    }
                }
            }
            if let report, !report.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    SectionLabel(text: L("conversation.activity.card.itsResponse"),
                                 chips: rounds > 1 ? [(key: "rounds", label: L("conversation.activity.card.rounds", ["count": rounds]), to: false)] : [])
                    PanelMarkdown(text: report)
                }
            }
        }
        .padding(.leading, 12)
        .padding(.top, 6)
        .padding(.bottom, 2)
        .overlay(alignment: .leading) { Rectangle().fill(AppTheme.border).frame(width: 2) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("tool-card-subagent")
    }
}

private struct SimilarityBody: View {
    let call: ThinkingCall

    var body: some View {
        var texts: [String: String] = [:]
        for item in call.raw?.args?["texts"]?.array ?? [] {
            if let id = item["id"]?.string, let text = item["text"]?.string { texts[id] = text }
        }
        let result = ToolCardFormat.similarity(call.view.excerpt ?? call.raw?.resultExcerpt)
        let threshold = result?.threshold ?? call.raw?.args?["threshold"].flatMap { $0.isNull ? nil : ActivityFormat.plain($0) }
        let pairs = (result?.clusters ?? []).flatMap { $0 }
        let meta = [
            L("conversation.activity.card.texts", ["count": texts.count]),
            threshold.map { L("conversation.activity.card.threshold", ["threshold": $0]) },
            result?.model,
        ].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        return VStack(alignment: .leading, spacing: 8) {
            Muted(text: meta, secondary: true)
            if result?.clusters != nil {
                Muted(text: L("conversation.activity.card.pairs", ["count": pairs.count]), secondary: true)
            }
            ForEach(Array(pairs.enumerated()), id: \.offset) { _, pair in
                VStack(alignment: .leading, spacing: 4) {
                    Prose(text: "“\(texts[pair.a] ?? pair.a)”", size: 16, lineHeight: 26)
                    Prose(text: "“\(texts[pair.b] ?? pair.b)”", size: 16, lineHeight: 26)
                    Muted(text: L("conversation.activity.card.score", ["score": String(format: "%.2f", pair.score)]), secondary: true)
                }
                .padding(.top, 4)
            }
        }
    }
}

// MARK: - A response under its fields

/// A step's response under the field names its node declares, never as JSON (StepFields.tsx):
/// text as prose, a list as numbered items, a choice as its choices with the picked one marked.
struct StepFieldsView: View {
    let value: [(String, JSONValue)]
    let fields: [ActivityOutputField]
    /// Show at most this many items of a list, with a link for the rest.
    var limit: Int?
    var onMore: (() -> Void)?

    var body: some View {
        let byKey = Dictionary(fields.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        VStack(alignment: .leading, spacing: 10) {
            ForEach(StepFieldsView.keys(value, fields), id: \.self) { key in
                let field = byKey[key]
                let v = value.first { $0.0 == key }?.1 ?? .null
                let hidden = (limit.map { (v.array?.count ?? 0) - $0 } ?? 0)
                VStack(alignment: .leading, spacing: 2) {
                    Text(field?.label.flatMap { $0.isEmpty ? nil : $0 } ?? ActivityFormat.labelFromKey(key))
                        .webText(serif: 17, 600, lineHeight: 28)
                        .foregroundStyle(AppTheme.textPrimary)
                        .accessibilityAddTraits(.isHeader)
                    FieldValueView(value: v, field: field, limit: limit)
                    if hidden > 0, let onMore {
                        PanelLink(text: L("conversation.activity.steps.showMore", ["count": hidden]), action: onMore)
                    }
                }
            }
        }
    }

    /// Keys in the order the node lists its fields, then any it wrote unlisted.
    static func keys(_ value: [(String, JSONValue)], _ fields: [ActivityOutputField]) -> [String] {
        let present = value.map(\.0)
        let listed = fields.map(\.key).filter(present.contains)
        return listed + present.filter { !listed.contains($0) }
    }
}

private struct FieldValueView: View {
    let value: JSONValue
    let field: ActivityOutputField?
    let limit: Int?

    var body: some View {
        if field?.type == "choice", let choices = field?.choices, !choices.isEmpty {
            FlowLayout(spacing: 6, lineSpacing: 6) {
                ForEach(choices, id: \.self) { choice in
                    let picked = ActivityFormat.plain(value) == choice
                    Text(choice)
                        .webText(13, picked ? 600 : 400, lineHeight: 18)
                        .foregroundStyle(picked ? AppTheme.primary : AppTheme.textMuted)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 2)
                        .background(picked ? AppTheme.primarySubtle : Color.clear)
                        .clipShape(Capsule())
                        .overlay(Capsule().strokeBorder(picked ? AppTheme.primary : AppTheme.border, lineWidth: 1))
                        .accessibilityAddTraits(picked ? .isSelected : [])
                        .accessibilityIdentifier(picked ? "step-field-choice-picked" : "step-field-choice")
                }
            }
        } else if let items = value.array {
            if items.isEmpty {
                Prose(text: "—").foregroundStyle(AppTheme.textMuted)
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(items.prefix(limit ?? items.count).enumerated()), id: \.offset) { index, item in
                        HStack(alignment: .top, spacing: 0) {
                            Text("\(index + 1).").webText(14, lineHeight: 28).foregroundStyle(AppTheme.textMuted)
                                .frame(width: 24.5, alignment: .trailing)
                                .padding(.trailing, 3.5)
                            ListItemView(item: item, fields: field?.fields ?? [])
                        }
                    }
                }
            }
        } else if case .object(let pairs) = value {
            StepFieldsView(value: pairs, fields: field?.fields ?? [], limit: limit)
        } else {
            ScalarText(value: value)
        }
    }
}

private struct ScalarText: View {
    let value: JSONValue

    var body: some View {
        switch value {
        case .null:
            Prose(text: "—").foregroundStyle(AppTheme.textMuted)
        case .string(let text) where text.isEmpty:
            Prose(text: "—").foregroundStyle(AppTheme.textMuted)
        default:
            Prose(text: ActivityFormat.plain(value))
        }
    }
}

/// What one item of a list says: its main text, then its other fields as a quiet line.
private struct ListItemView: View {
    let item: JSONValue
    let fields: [ActivityOutputField]

    var body: some View {
        if case .object = item {
            let parts = StepFieldsView.listItem(item, fields: fields)
            VStack(alignment: .leading, spacing: 0) {
                if let main = parts.main { Prose(text: main) }
                if !parts.facts.isEmpty {
                    Text(parts.facts.joined(separator: " · "))
                        .webText(13, lineHeight: 18)
                        .foregroundStyle(AppTheme.textSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        } else {
            ScalarText(value: item)
        }
    }
}

extension StepFieldsView {
    /// An item's main text (its first text field over 20 characters, else its longest text) and
    /// its other fields as facts, without the run's ids or a repeat of the main text.
    static func listItem(_ item: JSONValue, fields: [ActivityOutputField]) -> (main: String?, facts: [String]) {
        guard case .object(let pairs) = item else { return (ActivityFormat.plain(item), []) }
        let present = pairs.map(\.0)
        // The node's declared fields only: a run adds its own keys (ids) to items.
        let keys = (fields.isEmpty ? StepFieldsView.keys(pairs, fields) : fields.map(\.key).filter(present.contains))
            .filter { $0 != "id" }
        let valueOf = { (key: String) in pairs.first { $0.0 == key }?.1 ?? .null }
        let byKey = Dictionary(fields.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        let texts = keys.filter { valueOf($0).string != nil && (byKey[$0]?.type ?? "text") == "text" }
        let length = { (key: String) in valueOf(key).string?.utf16.count ?? 0 }
        let textKey = texts.first { length($0) > 20 } ?? texts.reduce(nil) { best, key in
            best.map { length(key) > length($0) ? key : $0 } ?? key
        }
        let main = textKey.map { ActivityFormat.plain(valueOf($0)) }
        let facts: [String] = keys.compactMap { key in
            let v = valueOf(key)
            guard key != textKey, !v.isNull, v.string != "" else { return nil }
            let shown = withoutIds(v.array.map { list in list.map { $0.string ?? $0.jsonString }.joined(separator: ", ") }
                ?? v.string ?? v.jsonString)
            guard !shown.isEmpty, shown != (main ?? "") else { return nil }
            let label = byKey[key]?.label.flatMap { $0.isEmpty ? nil : $0 } ?? ActivityFormat.labelFromKey(key)
            return "\(label): \(shown)"
        }
        return (main, facts)
    }
}

// MARK: - Status bar

/// Where the run's time went, in order (ActivityTimeline.tsx): memory, reasoning and each tool in
/// its own color, sized by how long it took. Steps of one kind that ran at once are one segment.
/// The legend reads the sequence; a segment shows what ran on tap.
struct ActivityTimelineView: View {
    let timeline: ThinkingTimeline

    @State private var picked: Int?

    var body: some View {
        let total = max(timeline.totalMs, 1)
        VStack(alignment: .leading, spacing: 8) {
            GeometryReader { geo in
                ZStack(alignment: .topLeading) {
                    RoundedRectangle(cornerRadius: 3).fill(AppTheme.surfaceInset)
                    ForEach(Array(timeline.segments.enumerated()), id: \.offset) { index, segment in
                        let left = geo.size.width * segment.startMs / total
                        let width = geo.size.width * max((segment.endMs - segment.startMs) / total, 0.008)
                        TimelineSegment(color: AppTheme.lane(segment.lane), running: segment.running)
                            .frame(width: width, height: 10)
                            .offset(x: left)
                            .contentShape(Rectangle())
                            .onTapGesture { picked = picked == index ? nil : index }
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 3))
            }
            .frame(height: 10)
            // The legend below reads the same sequence, and offers each segment's tap as an action.
            .accessibilityHidden(true)
            FlowLayout(spacing: 8, lineSpacing: 4) {
                ForEach(Array(timeline.legend.enumerated()), id: \.offset) { index, entry in
                    if index > 0 {
                        Text("→").webText(12, lineHeight: 16).foregroundStyle(AppTheme.border)
                            .webTextAccessibilityFrame()
                            // Named for the accessibility audit walk (`AuditFilter`): decoration
                            // between the entries, drawn in the web's border colour.
                            .accessibilityIdentifier("activity-timeline-arrow")
                    }
                    HStack(spacing: 5) {
                        RoundedRectangle(cornerRadius: 2).fill(AppTheme.lane(entry.lane)).frame(width: 8, height: 8)
                        Text(ActivityFormat.laneLabel(entry.lane)).foregroundStyle(AppTheme.textSecondary)
                            .webTextAccessibilityFrame()
                        Text(ActivityFormat.duration(Int(entry.ms)) + (entry.running ? "…" : ""))
                            .monospacedDigit()
                            .foregroundStyle(AppTheme.textPrimary)
                            .webTextAccessibilityFrame()
                    }
                    .webText(12, lineHeight: 16)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(L("conversation.activity.lane.barLabel", ["parts": timeline.legend.map {
                "\(ActivityFormat.laneLabel($0.lane)) \(ActivityFormat.duration(Int($0.ms)))"
            }.joined(separator: ", ")]))
            .accessibilityActions {
                ForEach(Array(timeline.segments.enumerated()), id: \.offset) { index, segment in
                    Button("\(ActivityFormat.laneLabel(segment.lane)) · \(segment.name) · \(ActivityFormat.duration(Int(segment.endMs - segment.startMs)))") {
                        picked = picked == index ? nil : index
                    }
                }
            }
            .accessibilityIdentifier("activity-timeline-legend")
            if let picked, picked < timeline.segments.count {
                let segment = timeline.segments[picked]
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(segment.name) · \(ActivityFormat.duration(Int(segment.endMs - segment.startMs)))")
                        .webText(13, 600, lineHeight: 18).foregroundStyle(AppTheme.textPrimary)
                    if let detail = segment.detail {
                        Text(detail).webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted)
                    }
                    if let count = segment.resultCount {
                        Text(L("conversation.activity.call.results", ["count": count])).webText(13, lineHeight: 18)
                            .foregroundStyle(AppTheme.textMuted)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(AppTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.border, lineWidth: 1))
                .accessibilityIdentifier("activity-timeline-tip")
            }
        }
        .padding(.top, 8)
        .padding(.bottom, 12)
        .accessibilityIdentifier("activity-timeline")
    }
}

private struct TimelineSegment: View {
    let color: Color
    let running: Bool
    @State private var dim = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        RoundedRectangle(cornerRadius: 2)
            .fill(color)
            .opacity(running && dim ? 0.35 : 1)
            .onAppear {
                guard running, Pulse.mayRun(reduceMotion: reduceMotion) else { return }
                withAnimation(.easeInOut(duration: 0.6).repeatForever(autoreverses: true)) { dim = true }
            }
    }
}

// MARK: - Reader

/// A step's prompt or response in full, as a full-height sheet (StepReader.tsx): fields or the
/// raw text, find in text, copy, and previous and next through the run's steps.
struct StepReaderSheet: View {
    let rows: [ThinkingRow]
    let texts: StepTextsById?
    let loading: Bool
    @State var rowIndex: Int
    @State var part: ReaderPart
    let onClose: () -> Void

    @State private var raw = false
    @State private var find = ""
    @State private var current = 0

    private struct Place: Equatable {
        var rowIndex: Int
        var part: ReaderPart
    }

    private func text(_ row: ThinkingRow, _ part: ReaderPart) -> String? {
        part == .prompt ? ActivityFormat.promptText(row, texts) : ActivityFormat.responseText(row, texts)
    }

    private func partLabel(_ part: ReaderPart) -> String { L("conversation.activity.evidence.\(part.rawValue)") }

    var body: some View {
        let row = rows[min(rowIndex, rows.count - 1)]
        let shown = text(row, part) ?? ""
        let value = part == .response ? responseFields(shown) : nil
        let showFields = value != nil && !raw
        let order = rows.enumerated().flatMap { i, r -> [Place] in
            guard r.kind != "memory" else { return [] }
            return [ReaderPart.prompt, .response].filter { text(r, $0) != nil }.map { Place(rowIndex: i, part: $0) }
        }
        let at = order.firstIndex(of: Place(rowIndex: rowIndex, part: part))
        let prev = at.flatMap { $0 > 0 ? order[$0 - 1] : nil }
        let next = at.flatMap { $0 < order.count - 1 ? order[$0 + 1] : nil }
        let steps = rows.filter { $0.kind != "memory" }
        let stepNumber = (steps.firstIndex { $0.id == row.id } ?? -1) + 1
        let meta = [
            L("conversation.activity.reader.stepOf", ["n": stepNumber, "count": steps.count]),
            row.rounds.count > 1 ? row.last.round.map { L("conversation.activity.steps.rounds", ["count": $0]) } : nil,
        ].compactMap { $0 }.joined(separator: " · ")
        let lines = shown.components(separatedBy: "\n")
        let hits = find.isEmpty ? 0 : lines.reduce(0) { $0 + Self.matches(of: find, in: $1).count }
        let title = "\(ActivityFormat.rowTitle(row)) · \(partLabel(part))"

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                ZStack {
                    let color = AppTheme.nodeColor(kind: row.kind, nodeType: row.nodeType)
                    Circle().fill(color.opacity(0.14))
                    Circle().strokeBorder(color, lineWidth: 1)
                }
                .frame(width: 18, height: 18)
                .accessibilityHidden(true)
                Text(title).webText(17, 600, lineHeight: 24).foregroundStyle(AppTheme.textPrimary).webLineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
                Button(action: onClose) {
                    WebIcon(name: "close", size: 16, color: AppTheme.textMuted).frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .padding(.vertical, -10)
                .padding(.trailing, -12)
                .accessibilityLabel(L("conversation.activity.reader.close"))
            }
            Text(meta).webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted)
                .padding(.leading, 28).padding(.top, 2).padding(.bottom, 12)
            HStack(spacing: 3) {
                ForEach([ReaderPart.prompt, .response], id: \.self) { p in
                    let enabled = text(row, p) != nil
                    Button { go(rowIndex, p) } label: {
                        Text(partLabel(p)).webText(14)
                            .foregroundStyle(enabled ? AppTheme.textPrimary : AppTheme.textDisabled)
                            .frame(maxWidth: .infinity, minHeight: 34)
                            .background(part == p ? AppTheme.primarySubtle : Color.clear)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(part == p ? AppTheme.primary : Color.clear, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(!enabled)
                    .accessibilityAddTraits(part == p ? [.isSelected, .isButton] : .isButton)
                }
            }
            .padding(3)
            .background(AppTheme.surfaceInset)
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .padding(.bottom, 10)
            HStack(spacing: 10) {
                if value != nil {
                    HStack(spacing: 0) {
                        toggle(L("conversation.activity.reader.fields"), on: !raw) { raw = false }
                        toggle(L("conversation.activity.reader.raw"), on: raw) { raw = true }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.border, lineWidth: 1))
                }
                Spacer(minLength: 0)
                Button { UIPasteboard.general.string = shown } label: {
                    Text(L("conversation.activity.reader.copyAll")).webText(13).foregroundStyle(AppTheme.primary)
                        .frame(minHeight: 30).padding(.horizontal, 4)
                }
                .buttonStyle(.plain)
            }
            .padding(.bottom, 10)
            if !showFields {
                HStack(spacing: 8) {
                    TextField(L("conversation.activity.reader.find"), text: $find)
                        .font(DSFont.roboto(15))
                        .foregroundStyle(AppTheme.textPrimary)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .onSubmit { if hits > 0 { current = (current + 1) % hits } }
                        .frame(minHeight: 38)
                        .accessibilityLabel(L("conversation.activity.reader.find"))
                    if !find.isEmpty {
                        Text(hits > 0 ? L("conversation.activity.reader.hits", ["n": current + 1, "count": hits])
                             : L("conversation.activity.reader.noHits"))
                            .webText(12).monospacedDigit().foregroundStyle(AppTheme.textMuted)
                            .accessibilityIdentifier("step-reader-hits")
                    }
                }
                .padding(.horizontal, 12)
                .background(AppTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.border, lineWidth: 1))
                .padding(.bottom, 10)
            }
            ScrollViewReader { proxy in
                ScrollView {
                    Group {
                        if loading && shown.isEmpty {
                            Text(L("conversation.activity.reader.loading")).webText(14).foregroundStyle(AppTheme.textMuted)
                        } else if showFields, let value {
                            StepFieldsView(value: value, fields: row.fields ?? [])
                        } else {
                            highlighted(lines)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                }
                .onChange(of: current) { _, _ in scrollToHit(proxy, lines) }
                .onChange(of: find) { _, _ in
                    current = 0
                    scrollToHit(proxy, lines)
                }
            }
            .background(AppTheme.surface)
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.border, lineWidth: 1))
            HStack(spacing: 12) {
                Button { if let prev { go(prev.rowIndex, prev.part) } } label: {
                    Text("‹ " + (prev.map { ActivityFormat.rowTitle(rows[$0.rowIndex]) } ?? L("conversation.activity.reader.previous")))
                        .webText(14).webLineLimit(1)
                        .foregroundStyle(prev == nil ? AppTheme.textDisabled : AppTheme.primary)
                        .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .disabled(prev == nil)
                Spacer(minLength: 0)
                Button { if let next { go(next.rowIndex, next.part) } } label: {
                    Text((next.map { ActivityFormat.rowTitle(rows[$0.rowIndex]) } ?? L("conversation.activity.reader.next")) + " ›")
                        .webText(14).webLineLimit(1)
                        .foregroundStyle(next == nil ? AppTheme.textDisabled : AppTheme.primary)
                        .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .disabled(next == nil)
            }
            .padding(.top, 12)
        }
        .padding(.horizontal, 16)
        .padding(.top, 20)
        .padding(.bottom, 16)
        .background(AppTheme.background)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("step-reader")
    }

    private func go(_ index: Int, _ to: ReaderPart) {
        rowIndex = index
        part = to
        current = 0
    }

    private func toggle(_ label: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label).webText(13)
                .foregroundStyle(on ? AppTheme.primary : AppTheme.textPrimary)
                .padding(.horizontal, 12)
                .frame(minHeight: 30)
                .background(on ? AppTheme.primarySubtle : Color.clear)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? [.isSelected, .isButton] : .isButton)
    }

    static func matches(of find: String, in line: String) -> [Range<String.Index>] {
        guard !find.isEmpty else { return [] }
        var out: [Range<String.Index>] = []
        var from = line.startIndex
        while from < line.endIndex, let range = line.range(of: find, options: .caseInsensitive, range: from..<line.endIndex) {
            out.append(range)
            from = range.upperBound
        }
        return out
    }

    private func highlighted(_ lines: [String]) -> some View {
        var hit = 0
        let rendered = lines.map { line -> AttributedString in
            var text = AttributedString(line.isEmpty ? " " : line)
            for range in Self.matches(of: find, in: line) {
                if let lower = AttributedString.Index(range.lowerBound, within: text),
                   let upper = AttributedString.Index(range.upperBound, within: text) {
                    text[lower..<upper].backgroundColor = hit == current ? AppTheme.findMatch : AppTheme.accentAmber.opacity(0.35)
                    if hit == current { text[lower..<upper].foregroundColor = AppTheme.textInverse }
                }
                hit += 1
            }
            return text
        }
        return LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rendered.enumerated()), id: \.offset) { index, line in
                Text(line)
                    .webText(serif: 17, lineHeight: 28)
                    .foregroundStyle(AppTheme.textPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .id(index)
            }
        }
    }

    private func scrollToHit(_ proxy: ScrollViewProxy, _ lines: [String]) {
        var seen = 0
        for (index, line) in lines.enumerated() {
            seen += Self.matches(of: find, in: line).count
            if seen > current {
                withAnimation { proxy.scrollTo(index, anchor: .center) }
                return
            }
        }
    }
}
