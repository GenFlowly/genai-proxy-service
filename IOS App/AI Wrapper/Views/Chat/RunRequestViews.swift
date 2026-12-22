import SwiftUI

// MARK: - The request in the composer's place (RunRequestDock.tsx)

/// What a paused run asks, in the composer's place: Approve, Ask for changes (a note) or
/// Reject for an approval, a typed reply for a question. Stop ends the run instead.
struct RunRequestDockView: View {
    let request: AwaitingInput
    /// Whose run asks (the model, when the turn has several).
    var source: String?
    /// False for someone who can read the chat but not answer (a viewer).
    var canAnswer = true
    /// Who can answer, named on a viewer's line.
    var answererName: String?
    /// Sends the answer; false keeps the request open to try again.
    let onAnswer: ([String: String]) async -> Bool
    var onStop: (() -> Void)?

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var writing = false
    @State private var text = ""
    @State private var sending = false
    @FocusState private var focused: Bool

    private var question: String { Self.question(for: request) }

    /// What the request asks, as its header shows it.
    static func question(for request: AwaitingInput) -> String {
        switch request.kind {
        case .approval: return request.question ?? ""
        case .toolApproval: return L("conversation.approval.useTool", ["tool": request.label ?? request.tool ?? ""])
        case .askUser, .humanInput: return request.prompt ?? L("conversation.approval.replyNeeded")
        }
    }

    /// What VoiceOver calls the text field: the question it answers, or what the note is for.
    static func fieldLabel(for request: AwaitingInput) -> String {
        request.isDecision ? L("conversation.approval.whatShouldChange") : question(for: request)
    }

    private var meta: String {
        var parts: [String] = []
        if let source { parts.append(source) }
        switch request.kind {
        case .approval:
            parts.append(L("conversation.approval.roundOf", ["round": request.round ?? 1, "max": request.maxRounds ?? 1]))
        case .toolApproval:
            parts.append(L("conversation.approval.callOf", ["index": request.index ?? 1, "count": request.count ?? 1]))
        default: break
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        Group {
            if !canAnswer {
                viewerLine
            } else if writing || !request.isDecision {
                writingBox
            } else {
                decisionBox
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    private var viewerLine: some View {
        HStack(spacing: 8) {
            WaitDot()
            (Text(answererName.map { L("conversation.approval.waitingFor", ["name": $0]) } ?? L("conversation.approval.waitingForOwner"))
                .foregroundStyle(AppTheme.textMuted)
             + Text(" ")
             + Text(question).foregroundStyle(AppTheme.textPrimary).fontWeight(.medium))
                .webText(14, lineHeight: 20)
            Spacer(minLength: 0)
        }
        .padding(14)
        .background(AppTheme.surfaceInset)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("run-request-viewer")
    }

    private var decisionBox: some View {
        // At the accessibility sizes the line beside the question goes under it: beside it, the
        // question wraps a few letters to a line.
        let stacksMeta = dynamicTypeSize.isAccessibilitySize
        let header = stacksMeta ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 8))
        return VStack(alignment: .leading, spacing: 12) {
            header {
                HStack(spacing: 8) {
                    WaitDot()
                    Text(question).webText(15, 600, lineHeight: 20).foregroundStyle(AppTheme.textPrimary)
                }
                if !stacksMeta { Spacer(minLength: 8) }
                if !meta.isEmpty {
                    Text(meta).webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted).fixedSize()
                }
            }
            FlowLayout(spacing: 8, lineSpacing: 8) {
                PillButton(label: L("conversation.approval.approve"), style: .primary, size: .sm, disabled: sending, minWidth: nil) {
                    send(request.decision("approve"))
                }
                .accessibilityIdentifier("run-request-approve")
                if request.canChange {
                    PillButton(label: L("conversation.approval.askForChanges"), style: .secondary, size: .sm, disabled: sending, minWidth: nil) {
                        writing = true
                        focused = true
                    }
                    .accessibilityIdentifier("run-request-changes")
                }
                PillButton(label: L("conversation.approval.reject"), style: .danger, size: .sm, disabled: sending, minWidth: nil) {
                    send(request.decision("reject"))
                }
                .accessibilityIdentifier("run-request-reject")
                if let onStop {
                    PillButton(label: L("conversation.approval.stop"), style: .secondary, size: .sm, disabled: sending, minWidth: nil, action: onStop)
                        .accessibilityIdentifier("run-request-stop")
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(AppTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(AppTheme.accentTeal, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("run-request")
    }

    private var writingBox: some View {
        let decides = request.isDecision
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if decides {
                    Text(L("conversation.approval.whatShouldChange")).webText(13, 500, lineHeight: 18).foregroundStyle(AppTheme.textPrimary)
                } else {
                    WaitDot()
                    Text(question).webText(15, 600, lineHeight: 20).foregroundStyle(AppTheme.textPrimary)
                }
                Spacer(minLength: 8)
                let line = decides ? [question, meta].filter { !$0.isEmpty }.joined(separator: " · ") : meta
                if !line.isEmpty {
                    Text(line).webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted).webLineLimit(1)
                }
            }
            TextField("", text: $text, prompt: Text(L(decides ? "conversation.approval.notePlaceholder" : "conversation.approval.replyPlaceholder"))
                .foregroundStyle(AppTheme.textMuted), axis: .vertical)
                .webText(16, lineHeight: 22)
                .foregroundStyle(AppTheme.textPrimary)
                .lineLimit(1...6)
                .focused($focused)
                .disabled(sending)
                .onChange(of: text) { _, value in
                    if value.count > AwaitingInput.noteMaxChars { text = String(value.prefix(AwaitingInput.noteMaxChars)) }
                }
                .accessibilityLabel(Self.fieldLabel(for: request))
                .accessibilityIdentifier("run-request-text")
            HStack(spacing: 8) {
                if decides {
                    PillButton(label: L("conversation.approval.back"), icon: "alt-arrow-left", style: .secondary, size: .sm, disabled: sending, minWidth: nil) {
                        writing = false
                    }
                    .accessibilityIdentifier("run-request-back")
                }
                Spacer(minLength: 0)
                if let onStop {
                    PillButton(label: L("conversation.approval.stop"), style: .secondary, size: .sm, disabled: sending, minWidth: nil, action: onStop)
                        .accessibilityIdentifier("run-request-stop")
                }
                Button {
                    send(decides ? request.decision("changes", note: trimmed) : request.reply(trimmed))
                } label: {
                    WebIcon(name: "send-icon", size: 18, color: trimmed.isEmpty ? AppTheme.textMuted : AppTheme.textOnPrimary)
                        .frame(width: 36, height: 36)
                        .background(trimmed.isEmpty ? AppTheme.surfaceInset : AppTheme.primaryFill)
                        .clipShape(Circle())
                }
                .buttonStyle(WebPressStyle())
                .disabled(sending || trimmed.isEmpty)
                .accessibilityLabel(L("conversation.approval.send"))
                .accessibilityIdentifier("run-request-send")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(AppTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(AppTheme.primary, lineWidth: 1))
        .onAppear { focused = true }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(decides ? "run-request-note" : "run-request-reply")
    }

    private func send(_ answer: [String: String]) {
        guard !sending else { return }
        sending = true
        Task {
            let ok = await onAnswer(answer)
            if !ok { sending = false }
        }
    }
}

/// The run is waiting on the person.
private struct WaitDot: View {
    var body: some View {
        Circle()
            .fill(AppTheme.accentTeal)
            .frame(width: 8, height: 8)
            .accessibilityHidden(true)
    }
}

// MARK: - In the response (RequestCardParts.tsx)

/// The call a tool approval asks about: the tool and exactly the arguments it would run with.
struct ToolCallArgsView: View {
    let request: AwaitingInput

    private static let proseArgs: Set<String> = ["query", "purpose", "question", "task", "content"]

    private static func label(_ key: String) -> String {
        switch key {
        case "query": return L("conversation.approval.args.query")
        case "include_domains": return L("conversation.approval.args.includeDomains")
        case "exclude_domains": return L("conversation.approval.args.excludeDomains")
        case "days": return L("conversation.approval.args.days")
        case "topic": return L("conversation.approval.args.topic")
        case "search_depth": return L("conversation.approval.args.depth")
        case "purpose": return L("conversation.approval.args.purpose")
        default: return humanized(key)
        }
    }

    private static func humanized(_ text: String) -> String {
        let words = text.replacingOccurrences(of: "_", with: " ").replacingOccurrences(of: "-", with: " ")
        return words.prefix(1).uppercased() + words.dropFirst()
    }

    private static func value(_ arg: AwaitingInput.ToolArg) -> String {
        if arg.key == "days", let n = Int(arg.value) { return L("conversation.approval.args.daysValue", ["count": n]) }
        return arg.key == "topic" || arg.key == "search_depth" ? humanized(arg.value) : arg.value
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(request.label ?? request.tool ?? "").webText(15, 600, lineHeight: 20).foregroundStyle(AppTheme.textPrimary)
                Text(L("conversation.approval.wantsToRun")).webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted)
            }
            Grid(alignment: .topLeading, horizontalSpacing: 16, verticalSpacing: 8) {
                ForEach(request.args, id: \.key) { arg in
                    GridRow {
                        Text(Self.label(arg.key)).webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted)
                        Text(Self.value(arg))
                            .webText(Self.proseArgs.contains(arg.key) ? 15 : 13, lineHeight: Self.proseArgs.contains(arg.key) ? 21 : 18)
                            .foregroundStyle(AppTheme.textPrimary)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("run-request-arg-\(arg.key)")
                    }
                }
            }
        }
        .padding(.leading, 16 + 2)
        .padding(.trailing, 16)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.border, lineWidth: 1))
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: 8, bottomLeadingRadius: 8, style: .circular)
                .fill(AppTheme.danger)
                .frame(width: 3)
        }
        .padding(.top, 18)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("run-request-tool-call")
    }
}

/// An Approval step's end in the turn's log, once the person answered.
private func approvalEnds(_ activity: [ActivityEvent]) -> [ActivityEvent] {
    activity.filter { $0.type == .stepEnd && $0.kind == "approval" && !$0.interrupted && $0.outcome != nil }
}

/// "Draft 1 · You asked for changes: …", one per earlier round the person sent back.
struct ApprovalRoundsView: View {
    let activity: [ActivityEvent]

    var body: some View {
        let changed = approvalEnds(activity).filter { $0.outcome == "changes" }
        if !changed.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(changed.enumerated()), id: \.offset) { _, end in
                    HStack(alignment: .top, spacing: 8) {
                        WebIcon(name: "refresh-icon", size: 14, color: AppTheme.textMuted)
                        (Text(L("conversation.approval.roundChanged", ["name": end.shown ?? end.name ?? "", "round": end.round ?? 1]))
                            .foregroundStyle(AppTheme.textMuted)
                         + Text(end.note.map { " “\($0)”" } ?? "").foregroundStyle(AppTheme.textPrimary))
                            .webText(13, lineHeight: 18)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("approval-round-changed")
                }
            }
            .padding(.bottom, 12)
        }
    }
}

/// How the last Approval step ended: Approved, Rejected or no reply, with its question and round.
struct ApprovalDecisionView: View {
    let activity: [ActivityEvent]

    var body: some View {
        if let last = approvalEnds(activity).last, last.outcome != "changes" {
            let approved = last.outcome == "approved"
            let word = approved ? L("conversation.approval.decided.approved")
                : last.outcome == "rejected" ? L("conversation.approval.decided.rejected")
                : L("conversation.approval.decided.noReply")
            let parts = last.outcome == "no_reply"
                ? [L("conversation.approval.decided.notApproved")]
                : [last.question ?? "", L("conversation.approval.round", ["round": last.round ?? 1])]
                    .filter { !$0.isEmpty }
            let rest = parts.joined(separator: " · ")
            HStack(spacing: 6) {
                if approved {
                    Image(systemName: "checkmark").font(.system(size: DSFont.scaledSize(12), weight: .semibold)).foregroundStyle(AppTheme.success)
                } else {
                    WebIcon(name: "close", size: 14, color: AppTheme.danger)
                }
                Text(word).webText(14, 600, lineHeight: 20).foregroundStyle(AppTheme.textPrimary)
                Text("· \(rest)").webText(14, lineHeight: 20).foregroundStyle(AppTheme.textMuted)
            }
            .padding(.top, 18)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(([word] + parts).joined(separator: ", "))
            .accessibilityIdentifier("approval-decision")
        }
    }
}
