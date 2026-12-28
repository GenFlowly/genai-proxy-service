import Combine
import SwiftUI

/// One Try it run of the agent (TryItRun with useAgentTestRuns' AgentTestRun).
struct AgentTryItRun: Identifiable, Equatable {
    enum Status: String { case running, done, stopped, failed }

    var id: String
    /// 1-based, oldest first.
    var number: Int
    var status: Status
    var startedAt: Date
    var durationMs: Int?
    var events: [ActivityEvent] = []
    var sources: [WebSource] = []
    var answer = ""
    /// Sent with the request, so Stop can cancel the run from the first moment.
    var generationId = ""
    var question: String
    /// The durable run's id, for a reply.
    var runId: String?
    /// The question the run waits on, while it waits.
    var awaiting: AwaitingInput?
    /// The run as kept with the agent; nil while it runs.
    var saved: SavedTestRun?
    /// Its activity log and answer are here (a kept run loads them when shown).
    var loaded = false
    var error: String?
    var stopReason: String?

    /// A kept run, numbered `number` among the agent's runs.
    init(saved: SavedTestRun, number: Int) {
        id = saved.id
        self.number = number
        status = Status(rawValue: saved.status) ?? .done
        startedAt = Self.date(saved.startedAt) ?? Date()
        durationMs = saved.durationMs
        question = saved.question
        self.saved = saved
    }

    init(id: String, number: Int, question: String, generationId: String, startedAt: Date = Date()) {
        self.id = id
        self.number = number
        status = .running
        self.startedAt = startedAt
        self.question = question
        self.generationId = generationId
        loaded = true
    }

    static func date(_ text: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return withFraction.date(from: text) ?? ISO8601DateFormatter().date(from: text)
    }

    /// How a run that streamed to its end ended: stopped by the person, failed by its turn's
    /// outcome, else done, timed by its turn when the log says.
    func ended(stopReason: String?, now: Date = Date()) -> AgentTryItRun {
        var run = self
        let turnEnd = events.first { $0.type == .turnEnd }
        run.status = stopReason == AgentTryItModel.cancelled ? .stopped : turnEnd?.turnOutcome == "error" ? .failed : .done
        run.durationMs = turnEnd?.durationMs ?? Int(now.timeIntervalSince(startedAt) * 1000)
        run.awaiting = nil
        run.error = nil
        return run
    }
}

/// The agent editor's test runs (useAgentTestRuns.ts). A run streams the agent's answer (your
/// draft, else the committed version) through the chat's stream client with `testRun`, so the
/// server saves no conversation and learns nothing; it keeps the run with the agent until it's
/// deleted. Stop cancels it like the chat's Stop; a run paused for input resumes with the reply.
@MainActor
final class AgentTryItModel: ObservableObject, Identifiable {
    static let cancelled = "cancelled"

    nonisolated var id: String { agentId }

    @Published var prompt = ""
    /// Oldest first.
    @Published private(set) var runs: [AgentTryItRun] = []
    @Published private(set) var shownRunId: String?
    @Published var errorMessage: String?

    nonisolated let agentId: String
    private let getToken: () async throws -> String
    private var tasks: [String: Task<Void, Never>] = [:]

    init(agentId: String, getToken: @escaping () async throws -> String) {
        self.agentId = agentId
        self.getToken = getToken
    }

    var running: Bool { runs.contains { $0.status == .running } }
    var shown: AgentTryItRun? { runs.first { $0.id == shownRunId } }

    /// The chat's first model: Try it runs the agent on it, as the web does.
    static func config(_ configs: [AIConfig]) -> AIConfig? {
        configs.first { !$0.model.trimmingCharacters(in: .whitespaces).isEmpty }
    }

    private func patch(_ id: String, _ change: (inout AgentTryItRun) -> Void) {
        guard let index = runs.firstIndex(where: { $0.id == id }) else { return }
        change(&runs[index])
    }

    /// The agent's kept runs, newest first from the server, numbered from the oldest.
    func loadKept() async {
        do {
            let saved = try await AgentTestRunsService.list(token: try await getToken(), graphId: agentId)
            let kept = saved.enumerated().map { AgentTryItRun(saved: $0.element, number: saved.count - $0.offset) }.reversed()
            runs = Array(kept) + runs.filter { $0.saved == nil }
        } catch {
            errorMessage = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    func show(_ id: String?) {
        shownRunId = id
        guard let id, let run = runs.first(where: { $0.id == id }), let saved = run.saved, !run.loaded else { return }
        Task {
            do {
                let detail = try await AgentTestRunsService.get(token: try await getToken(), graphId: agentId, runId: saved.id)
                patch(id) {
                    $0.events = detail.activity
                    $0.answer = detail.response
                    $0.error = detail.error
                    $0.stopReason = detail.stopReason
                    $0.loaded = true
                }
            } catch {
                patch(id) { $0.error = (error as? APIError)?.message ?? error.localizedDescription }
            }
        }
    }

    func run(config: AIConfig) {
        let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !running else { return }
        let id = UUID().uuidString
        let generationId = UUID().uuidString
        runs.append(AgentTryItRun(id: id, number: (runs.map(\.number).max() ?? 0) + 1, question: text, generationId: generationId))
        shownRunId = id
        prompt = ""
        tasks[id] = Task { [weak self] in
            await self?.stream(id: id, text: text, config: config, generationId: generationId)
        }
    }

    private func stream(id: String, text: String, config: AIConfig, generationId: String) async {
        var stopReason: String?
        do {
            let token = try await getToken()
            let request = GenerateTextStreamRequest(
                aiConfig: config,
                prompt: Prompt(instructionId: "", instructionVersion: "", prompt: text),
                selectedResponseId: "",
                conversationId: "",
                client: ClientID.app,
                agentId: agentId,
                generationId: generationId,
                testRun: true
            )
            let callbacks = StreamCallbacks(
                onDelta: { [weak self] chunk in self?.patch(id) { $0.answer += chunk } },
                onContentReset: { [weak self] in self?.patch(id) { $0.answer = "" } },
                onStopReason: { [weak self] reason in
                    stopReason = reason
                    self?.patch(id) { $0.stopReason = reason }
                },
                onActivity: { [weak self] event in self?.patch(id) { $0.events.append(event) } },
                onWebSources: { [weak self] sources in self?.patch(id) { $0.sources = sources } },
                onAwaitingInput: { [weak self] payload in
                    self?.patch(id) {
                        $0.awaiting = payload
                        $0.error = nil
                        if let runId = payload.runId { $0.runId = runId }
                    }
                },
                onRun: { [weak self] runId, _ in self?.patch(id) { $0.runId = runId } }
            )
            try await GenerateTextStreamService.generateTextStream(token: token, request: request, callbacks: callbacks)
            patch(id) { $0 = $0.ended(stopReason: stopReason) }
        } catch {
            let stopped = Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled
            patch(id) { run in
                run.durationMs = Int(Date().timeIntervalSince(run.startedAt) * 1000)
                run.awaiting = nil
                if stopped {
                    run.status = .stopped
                    run.stopReason = Self.cancelled
                } else {
                    run.status = .failed
                    run.error = (error as? APIError)?.message ?? error.localizedDescription
                }
            }
        }
        tasks[id] = nil
        await adopt(id)
    }

    /// A finished run becomes the one the server kept, with what streamed.
    private func adopt(_ localId: String) async {
        guard let saved = try? await AgentTestRunsService.list(token: try await getToken(), graphId: agentId),
              let live = runs.first(where: { $0.id == localId }) else { return }
        let known = Set(runs.compactMap { $0.saved?.id })
        guard let fresh = saved.first(where: { kept in
            !known.contains(kept.id) && (live.runId.map { kept.id.hasSuffix("#\($0)") } ?? true)
        }) else { return }
        patch(localId) { run in
            run.id = fresh.id
            run.saved = fresh
            run.status = AgentTryItRun.Status(rawValue: fresh.status) ?? run.status
            run.durationMs = fresh.durationMs ?? run.durationMs
            run.loaded = true
        }
        if shownRunId == localId { shownRunId = fresh.id }
    }

    /// Cancels the running run's generation, then its stream.
    func stop() {
        guard let running = runs.first(where: { $0.status == .running }) else { return }
        Task {
            if let token = try? await getToken() { _ = await StreamRecoveryService.cancelGeneration(token: token, id: running.generationId) }
            tasks[running.id]?.cancel()
        }
    }

    /// Leaving the editor cancels a run still going: it would otherwise run on the account's keys.
    func cancelAll() {
        for run in runs where run.status == .running {
            let generationId = run.generationId
            let getToken = getToken
            Task { if let token = try? await getToken() { _ = await StreamRecoveryService.cancelGeneration(token: token, id: generationId) } }
            tasks[run.id]?.cancel()
        }
    }

    /// The shown run's answer to what it waits on; false keeps the question open.
    func answer(_ value: [String: String]) async -> Bool {
        guard let waiting = shown, let request = waiting.awaiting, let runId = waiting.runId,
              let token = try? await getToken() else { return false }
        var failure = L("agentsPage.graphEditorPage.tryIt.replyFailed")
        var isTaken = false
        do {
            isTaken = try await StreamRecoveryService.resumeRun(token: token, runId: runId, conversationId: "", answer: value)
        } catch {
            failure = error.changeFailure(failure)
        }
        if !isTaken {
            patch(waiting.id) { $0.error = failure }
            return false
        }
        patch(waiting.id) { run in
            if run.awaiting?.requestId == request.requestId {
                run.awaiting = nil
                run.error = nil
            }
        }
        return true
    }

    func delete(_ id: String) async {
        guard let run = runs.first(where: { $0.id == id }) else { return }
        do {
            if let saved = run.saved { try await AgentTestRunsService.delete(token: try await getToken(), graphId: agentId, runId: saved.id) }
            runs.removeAll { $0.id == id }
            if shownRunId == id { shownRunId = nil }
        } catch {
            errorMessage = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    func deleteAll() async {
        do {
            try await AgentTestRunsService.deleteAll(token: try await getToken(), graphId: agentId)
            runs.removeAll { $0.status != .running }
            if !runs.contains(where: { $0.id == shownRunId }) { shownRunId = nil }
        } catch {
            errorMessage = (error as? APIError)?.message ?? error.localizedDescription
        }
    }
}

/// Try it on a phone (AgentTryIt.tsx with the editor's run dock): ask the agent a question and
/// watch the run in the chat's thinking panel, its response under it, without a conversation
/// or memory. Earlier runs stay listed with the agent until they're deleted.
struct AgentTryItSheet: View {
    @ObservedObject var model: AgentTryItModel
    /// The chat's model the run uses; nil turns Run off.
    let config: AIConfig?
    let publishedVersion: Int
    let onClose: () -> Void

    @State private var confirmingDeleteAll = false
    @FocusState private var promptFocused: Bool

    private var disabledReason: String? { config == nil ? L("agentsPage.graphEditorPage.tryIt.noModel") : nil }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                WebIcon(name: "send-icon", size: 15, color: AppTheme.textMuted)
                Text(L("agentsPage.graphEditorPage.tryIt.title")).webText(17, 600).foregroundStyle(AppTheme.textPrimary)
                InfoDot(text: L("agentsPage.graphEditorPage.tryIt.note"))
                Spacer()
                Button(L("agentsPage.graphEditorPage.tryIt.close"), action: onClose)
                    .webText(15, 500)
                    .foregroundStyle(AppTheme.primary)
                    .accessibilityIdentifier("agent-try-it-close")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            Rectangle().fill(AppTheme.border).frame(height: 1)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    askCard
                    if let error = model.errorMessage {
                        Text(error).webText(13.5).foregroundStyle(AppTheme.danger).accessibilityIdentifier("agent-try-it-error")
                    }
                    if let run = model.shown { shownRun(run) }
                    if !model.runs.isEmpty { runsCard }
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(AppTheme.background)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-try-it")
    }

    // MARK: Question

    @ViewBuilder
    private var askCard: some View {
        if let run = model.shown, let request = run.awaiting {
            RunRequestDockView(request: request, onAnswer: { await model.answer($0) }, onStop: { model.stop() })
                .id("\(run.id):\(request.requestId ?? "")")
        } else {
            VStack(alignment: .leading, spacing: 10) {
                TextField(L("agentsPage.graphEditorPage.tryIt.placeholder"), text: $model.prompt, axis: .vertical)
                    .lineLimit(2...6)
                    .webText(15, lineHeight: 21)
                    .foregroundStyle(AppTheme.textPrimary)
                    .focused($promptFocused)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(AppTheme.background, in: RoundedRectangle(cornerRadius: DSRadius.md))
                    .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(promptFocused ? AppTheme.primary : AppTheme.border, lineWidth: 1))
                    .accessibilityLabel(L("agentsPage.graphEditorPage.tryIt.placeholder"))
                    .accessibilityIdentifier("agent-try-it-prompt")
                HStack(spacing: 10) {
                    if let disabledReason {
                        Text(disabledReason).webText(12.5, lineHeight: 17).foregroundStyle(AppTheme.textMuted)
                    }
                    Spacer(minLength: 0)
                    if model.running {
                        PillButton(label: L("agentsPage.graphEditorPage.tryIt.stop"), style: .secondary, size: .sm, minWidth: nil) { model.stop() }
                            .accessibilityIdentifier("agent-try-it-stop")
                    } else {
                        PillButton(
                            label: L("agentsPage.graphEditorPage.tryIt.run"), size: .sm,
                            disabled: model.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || config == nil,
                            minWidth: nil
                        ) {
                            guard let config else { return }
                            promptFocused = false
                            model.run(config: config)
                        }
                        .accessibilityIdentifier("agent-try-it-run")
                    }
                }
            }
            .padding(12)
            .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.lg))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.lg).strokeBorder(AppTheme.border, lineWidth: 1))
        }
    }

    // MARK: The shown run

    private func shownRun(_ run: AgentTryItRun) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text(L("agentsPage.graphEditorPage.tryIt.runName", ["n": run.number])).webText(15, 600).foregroundStyle(AppTheme.textPrimary)
                statusChip(run)
                Spacer(minLength: 0)
                Button { model.show(nil) } label: {
                    Text(L("agentsPage.graphEditorPage.tryIt.hideRun")).webText(13, 500).foregroundStyle(AppTheme.primary)
                }
                .accessibilityIdentifier("agent-try-it-hide-run")
            }
            Text(run.question).webText(14, lineHeight: 20).foregroundStyle(AppTheme.textMuted)
                .accessibilityIdentifier("agent-try-it-question")
            ActivityPanel(events: run.events, isLive: run.status == .running, citedSources: run.sources.isEmpty ? nil : run.sources, stopReason: run.stopReason)
                .id(run.id)
            if !run.answer.isEmpty {
                ReaderFriendlyMarkdownView(text: run.answer, sources: run.sources.isEmpty ? nil : run.sources, options: .init(turnTextSize: 16))
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("agent-try-it-answer")
            } else if run.status == .running {
                PulseDot()
            }
            if let error = run.error {
                Text(error).webText(13.5, lineHeight: 19).foregroundStyle(AppTheme.danger)
                    .accessibilityIdentifier("agent-try-it-run-error")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-try-it-shown")
    }

    // MARK: Runs

    private var runsCard: some View {
        let finished = model.runs.filter { $0.status != .running }
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                WebIcon(name: "refresh-icon", size: 14, color: AppTheme.textMuted)
                Text(L("agentsPage.graphEditorPage.tryIt.runsTitle")).webText(14, 600).foregroundStyle(AppTheme.textPrimary)
                Text(L("agentsPage.graphEditorPage.tryIt.runsCount", ["count": model.runs.count])).webText(12.5).foregroundStyle(AppTheme.textMuted)
                Spacer(minLength: 0)
                if !finished.isEmpty {
                    Button { confirmingDeleteAll.toggle() } label: {
                        WebIcon(name: "more-vertical", size: 16, color: AppTheme.textMuted).frame(width: 32, height: 32)
                    }
                    .accessibilityLabel(L("agentsPage.graphEditorPage.tryIt.moreRuns"))
                    .accessibilityIdentifier("agent-try-it-more")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            if confirmingDeleteAll {
                HStack(spacing: 12) {
                    Text(L("agentsPage.graphEditorPage.tryIt.deleteAllConfirm", ["count": finished.count])).webText(13.5).foregroundStyle(AppTheme.textPrimary)
                    Spacer(minLength: 0)
                    Button(L("agentsPage.graphEditorPage.tryIt.deleteAll")) {
                        confirmingDeleteAll = false
                        Task { await model.deleteAll() }
                    }
                    .webText(13.5, 600).foregroundStyle(AppTheme.danger)
                    .accessibilityIdentifier("agent-try-it-delete-all")
                    Button(L("agentsPage.graphEditorPage.tryIt.cancel")) { confirmingDeleteAll = false }
                        .webText(13.5).foregroundStyle(AppTheme.textMuted)
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 8)
            }
            ForEach(model.runs.sorted { $0.startedAt > $1.startedAt }) { run in
                Rectangle().fill(AppTheme.border).frame(height: 1)
                runRow(run)
            }
        }
        .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.lg))
        .overlay(RoundedRectangle(cornerRadius: DSRadius.lg).strokeBorder(AppTheme.border, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-try-it-runs")
    }

    private func runRow(_ run: AgentTryItRun) -> some View {
        let name = L("agentsPage.graphEditorPage.tryIt.runName", ["n": run.number])
        return HStack(alignment: .top, spacing: 8) {
            Button { model.show(run.id) } label: {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 8) {
                        Text(name).webText(14, 600).foregroundStyle(AppTheme.textPrimary)
                        statusChip(run)
                        Text(Self.when(run.startedAt)).webText(12).foregroundStyle(AppTheme.textMuted)
                    }
                    Text(run.question).webText(13, lineHeight: 18).foregroundStyle(AppTheme.textPrimary).lineLimit(2)
                        .multilineTextAlignment(.leading)
                    if let detail = detail(run) {
                        Text(detail).webText(12, lineHeight: 16).foregroundStyle(AppTheme.textMuted)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(WebPressStyle())
            .accessibilityIdentifier("agent-try-it-run-\(run.number)")
            if run.status != .running {
                Button { Task { await model.delete(run.id) } } label: {
                    WebIcon(name: "trash", size: 14, color: AppTheme.textMuted).frame(width: 32, height: 32)
                }
                .accessibilityLabel(L("agentsPage.graphEditorPage.tryIt.deleteRun", ["run": name]))
                .accessibilityIdentifier("agent-try-it-delete-\(run.number)")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(run.id == model.shownRunId ? AppTheme.surfaceInset : Color.clear)
    }

    private func statusChip(_ run: AgentTryItRun) -> some View {
        let time = ActivityFormat.duration(run.durationMs).isEmpty ? "–" : ActivityFormat.duration(run.durationMs)
        let text: String
        let color: Color
        switch run.status {
        case .running: text = L("agentsPage.graphEditorPage.tryIt.rowRunning"); color = AppTheme.primary
        case .stopped: text = L("agentsPage.graphEditorPage.tryIt.rowStopped", ["time": time]); color = AppTheme.textMuted
        case .failed: text = L("agentsPage.graphEditorPage.tryIt.rowFailed"); color = AppTheme.danger
        case .done: text = L("agentsPage.graphEditorPage.tryIt.rowDone", ["time": time]); color = AppTheme.textMuted
        }
        return Text(text).webText(11.5, 500).foregroundStyle(color)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(AppTheme.surfaceInset, in: Capsule())
            .accessibilityIdentifier("agent-try-it-status-\(run.number)")
    }

    /// Under a kept run's question: the version it ran, the model and the cost.
    private func detail(_ run: AgentTryItRun) -> String? {
        guard let saved = run.saved else { return nil }
        var parts = [saved.draft
            ? L("agentsPage.graphEditorPage.tryIt.draftFrom", ["version": saved.version])
            : L("agentsPage.graphEditorPage.tryIt.versionN", ["version": saved.version]), saved.model]
        if let cost = saved.costUsd { parts.append(ResponseCardView.formatUsd(cost)) }
        var text = parts.filter { !$0.isEmpty }.joined(separator: " · ")
        if saved.version != publishedVersion { text += " · " + L("agentsPage.graphEditorPage.tryIt.editedSince") }
        return text
    }

    static func when(_ date: Date, now: Date = Date()) -> String {
        let minutes = Int(now.timeIntervalSince(date) / 60)
        return minutes < 1 ? L("agentsPage.graphEditorPage.tryIt.justNow") : L("agentsPage.graphEditorPage.tryIt.minutesAgo", ["count": minutes])
    }
}
