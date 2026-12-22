import SwiftUI

/// Wording and formatting for the activity panel (activity.format.ts).
enum ActivityFormat {
    /// "0.4s", "4.8s", "14s", "1m 05s".
    static func duration(_ ms: Int?) -> String {
        guard let ms else { return "" }
        let value = max(0, ms)
        if value < 10_000 { return String(format: "%.1fs", max(0.1, Double(value) / 1000)) }
        if value < 60_000 { return "\(Int((Double(value) / 1000).rounded()))s" }
        var minutes = value / 60_000
        var seconds = Int((Double(value % 60_000) / 1000).rounded())
        if seconds == 60 { minutes += 1; seconds = 0 }
        return "\(minutes)m " + String(format: "%02d", seconds) + "s"
    }

    /// The letter shown when a site has no usable icon.
    static func monogram(_ domain: String) -> String {
        guard let first = domain.first(where: { $0.isLetter || $0.isNumber }) else { return "?" }
        return String(first).uppercased()
    }

    /// Only https icons load: App Transport Security blocks http ones.
    static func usableFavicon(_ favicon: String?) -> URL? {
        guard let favicon, favicon.hasPrefix("https://") else { return nil }
        return URL(string: favicon)
    }

    private static let rfc1123: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        return f
    }()
    private static let dayOnly: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()
    private static let display: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .medium
        f.timeStyle = .none
        // Providers send midnight UTC for a calendar date; the viewer's timezone would
        // move it to the previous day west of Greenwich.
        f.timeZone = TimeZone(identifier: "UTC")
        return f
    }()

    /// A source's publish date as a short calendar date ("Oct 25, 2026").
    static func sourceDate(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        let iso = ISO8601DateFormatter()
        let date = rfc1123.date(from: raw)
            ?? iso.date(from: raw)
            ?? dayOnly.date(from: String(raw.prefix(10)))
        return date.map { display.string(from: $0) }
    }

    private static let friendlyTools: [String: String] = [
        "web_search": "conversation.activity.tool.webSearch",
        "search_knowledge_base": "conversation.activity.tool.knowledge",
        "spawn_agent": "conversation.activity.tool.subagent",
        "write_todos": "conversation.activity.tool.plan",
        "fs_read": "conversation.activity.tool.fileRead",
        "fs_write": "conversation.activity.tool.fileWrite",
        "fs_list": "conversation.activity.tool.fileList",
        "generate_pdf": "conversation.activity.tool.pdf",
        "ask_user": "conversation.activity.tool.askUser",
        "read_conversation_turn": "conversation.activity.tool.readTurn",
    ]

    static func toolLabel(_ name: String) -> String {
        friendlyTools[name].map { L($0) } ?? name
    }

    private static func toolList(_ names: [String]) -> String {
        var seen: [String] = []
        for name in names where !seen.contains(name) { seen.append(name) }
        return seen.map(toolLabel).joined(separator: ", ")
    }

    static func phaseLabel(_ id: ActivityPhaseID, view: ActivityView) -> String {
        if id == .search {
            let families = view.beats.compactMap { beat -> ActivityToolFamily? in
                if case .tools(let family, _, _, _, _, _, _) = beat.kind { return family }
                return nil
            }
            let onlySearch = !families.isEmpty && families.allSatisfy { $0 == .search }
            return L(onlySearch ? "conversation.activity.phase.search" : "conversation.activity.phase.tools")
        }
        return L("conversation.activity.phase.\(id.rawValue)")
    }

    /// The bold one-line title of a story beat.
    static func beatTitle(_ beat: ActivityBeat) -> String {
        switch beat.kind {
        case .memory(let core, let recalled, _, _):
            if core + recalled == 0 { return L("conversation.activity.beat.memoryNone") }
            if recalled > 0 { return L("conversation.activity.beat.memoryRecalled", ["core": core, "recalled": recalled]) }
            return L("conversation.activity.beat.memoryCore", ["count": core])
        case .plan(let round, _, let requests, let family):
            let count = requests.count
            switch family {
            case .search:
                return L(round > 1 ? "conversation.activity.beat.planMoreSearches" : "conversation.activity.beat.planSearches",
                         ["count": count])
            case .subagent: return L("conversation.activity.beat.planDelegate", ["count": count])
            case .plan: return L("conversation.activity.beat.planPlan")
            default: return L("conversation.activity.beat.planTools", ["tools": toolList(requests.map(\.name))])
            }
        case .tools(let family, let calls, _, _, _, _, _):
            let count = calls.count
            switch family {
            case .search: return L("conversation.activity.beat.toolsSearch", ["count": count])
            case .knowledge: return L("conversation.activity.beat.toolsKnowledge", ["count": count])
            case .subagent: return L("conversation.activity.beat.toolsSubagent", ["count": count])
            case .plan: return L("conversation.activity.beat.toolsPlan")
            case .files: return L("conversation.activity.beat.toolsFiles")
            case .other: return L("conversation.activity.beat.toolsOther", ["count": count, "tools": toolList(calls.map(\.name))])
            }
        case .read(let sourcesRead):
            return sourcesRead > 0
                ? L("conversation.activity.beat.read", ["count": sourcesRead])
                : L("conversation.activity.beat.readNone")
        case .answer(let outcome, let citedSources):
            if outcome == "structured" { return L("conversation.activity.beat.answerStructured") }
            return citedSources.isEmpty
                ? L("conversation.activity.beat.answer")
                : L("conversation.activity.beat.answerFromSources", ["count": citedSources.count])
        case .thinking(let writing, _):
            let doing = writing ? "Writing" : "Thinking"
            if beat.status == .stopped { return L("conversation.activity.beat.stopped\(doing)") }
            if beat.status == .failed { return L("conversation.activity.beat.failed\(doing)") }
            return L(writing ? "conversation.activity.beat.writing" : "conversation.activity.beat.thinking")
        case .output(let name, let summary):
            return summary ?? L("conversation.activity.beat.output", ["name": name])
        case .empty(let name):
            return L("conversation.activity.beat.empty", ["name": name])
        case .input:
            return L("conversation.activity.beat.input")
        }
    }

    /// What the agent is doing right now, for the live header ("searching: …").
    static func currentLabel(_ current: ActivityCurrent?) -> String? {
        switch current {
        case .none: return nil
        case .memory: return L("conversation.activity.current.memory")
        case .thinking: return L("conversation.activity.current.thinking")
        case .writing: return L("conversation.activity.current.writing")
        case .search(let query):
            return query.map { L("conversation.activity.current.searchQuery", ["query": $0]) }
                ?? L("conversation.activity.current.search")
        case .tool(let name): return L("conversation.activity.current.tool", ["tool": toolLabel(name)])
        case .input: return L("conversation.activity.current.input")
        }
    }

    /// The collapsed header: "Thought for 22s · 6 searches · 31 sources, 6 cited".
    static func header(_ view: ActivityView) -> (title: String, summary: [String]) {
        let time = duration(view.totalMs)
        var summary: [String] = []
        let title: String
        switch view.status {
        case .live:
            if !time.isEmpty { summary.append(time) }
            if let now = currentLabel(view.current) { summary.append(now) }
            return (L(view.waiting ? "conversation.activity.header.waiting" : "conversation.activity.header.thinking"), summary)
        case .failed:
            title = time.isEmpty ? L("conversation.activity.header.failed") : L("conversation.activity.header.failedAfter", ["time": time])
        case .stopped:
            title = time.isEmpty ? L("conversation.activity.header.stopped") : L("conversation.activity.header.stoppedAfter", ["time": time])
        case .done:
            title = time.isEmpty ? L("conversation.activity.header.thought") : L("conversation.activity.header.thoughtFor", ["time": time])
        }
        if view.searchesUsed > 0 {
            summary.append(L("conversation.activity.header.searches", ["count": view.searchesUsed]))
        }
        if view.sourcesFound > 0 {
            if let cited = view.sourcesCited {
                summary.append(L("conversation.activity.header.sourcesCited", ["count": view.sourcesFound, "cited": cited]))
            } else {
                summary.append(L("conversation.activity.header.sources", ["count": view.sourcesFound]))
            }
        }
        return (title, summary)
    }

    /// The receipt's tiles, in order: the time, the memories the turn recalled, every source it
    /// found and how many of them the answer cites (pending while live).
    static func receiptTiles(_ view: ActivityView) -> [ActivityReceiptTile] {
        let time = duration(view.totalMs)
        let cited = view.sourcesCited.map(String.init) ?? (view.sourcesFound == 0 ? "0" : "–")
        let citedPending = view.sourcesCited == nil && view.sourcesFound > 0 && view.status == .live
        return [
            ActivityReceiptTile(label: L("conversation.activity.tile.time"), value: time.isEmpty ? "–" : time,
                                sub: nil, id: "activity-tile-time"),
            ActivityReceiptTile(label: L("conversation.activity.tile.memoryRecalled"),
                                value: "\(view.memoriesCore + view.memoriesRecalled)",
                                sub: view.memoriesRecalled > 0
                                    ? L("conversation.activity.tile.memoriesSplit",
                                        ["recalled": view.memoriesRecalled, "core": view.memoriesCore])
                                    : nil,
                                id: "activity-tile-memories"),
            ActivityReceiptTile(label: L("conversation.activity.tile.allSources"), value: "\(view.sourcesFound)",
                                sub: nil, id: "activity-tile-sources"),
            ActivityReceiptTile(label: L("conversation.activity.tile.cited"), value: cited,
                                sub: citedPending ? L("conversation.activity.tile.citedPending") : nil,
                                id: "activity-tile-cited"),
        ]
    }
}

/// One of the receipt's tiles; `id` is its accessibility identifier, as the web's test id.
struct ActivityReceiptTile: Equatable {
    let label: String
    let value: String
    let sub: String?
    let id: String
}

extension AppTheme {
    /// The panel's time phases: the palette's categorical accents, with primary for memory.
    static func activityPhase(_ id: ActivityPhaseID) -> Color {
        switch id {
        case .setup: return textMuted
        case .memory: return primary
        case .plan: return accentAmber
        case .search: return accentViolet
        case .coding: return accentFuchsia
        case .reason: return accentGreen
        case .answer: return accentTeal
        }
    }
}

/// A step's whole texts, kept with the message and fetched on demand (its author only).
struct StepTexts: Equatable {
    var system: String?
    var prompt: String?
    var response: String?
}

typealias StepTextsById = [String: StepTexts]

/// Which text the reader opens: a step's prompt or its response.
enum ReaderPart: String { case prompt, response }

/// Wording for the thinking panel's steps (ThinkingStory.tsx, ToolCard.tsx, StepFields.tsx).
extension ActivityFormat {
    /// The coding CLIs the Mac app runs, by the names the agent editor shows (CODING_AGENTS).
    private static let codingAgents: [String: String] = [
        "claude-code": "Claude Code",
        "codex": "Codex",
        "opencode": "OpenCode",
    ]

    /// A coding CLI's name, as the editor shows it.
    static func codingAgentName(_ agent: String?) -> String? {
        guard let agent, !agent.isEmpty else { return nil }
        return codingAgents[agent] ?? agent
    }

    static func rowTitle(_ row: ThinkingRow) -> String {
        if row.kind == "coding", let agent = codingAgentName(row.coding?.agent) {
            guard let workspace = row.coding?.workspace, !workspace.isEmpty else { return agent }
            return L("conversation.activity.coding.title", ["agent": agent, "workspace": workspace])
        }
        var parts = [row.name]
        if let approval = row.approval, approval.round > 1 {
            parts.append(L("conversation.activity.steps.round", ["round": approval.round]))
        }
        if let label = row.itemLabel { parts.append(label) }
        if let pass = row.pass {
            parts.append(pass.of.map { L("conversation.activity.steps.pass", ["n": pass.n, "of": $0]) }
                ?? L("conversation.activity.steps.passNoMax", ["n": pass.n]))
        }
        return parts.joined(separator: " · ")
    }

    /// The step's response text: the whole of it when fetched, else what the log holds.
    static func responseText(_ row: ThinkingRow, _ texts: StepTextsById?) -> String? {
        let last = row.last
        return texts?[last.stepId]?.response
            ?? last.response?.text
            ?? (last.status != .done ? last.liveText?.text : nil)
    }

    /// The step's prompt text: the whole of it when fetched, else what the log holds.
    static func promptText(_ row: ThinkingRow, _ texts: StepTextsById?) -> String? {
        let first = row.rounds[0]
        return texts?[first.stepId]?.prompt ?? first.prompt?.text
    }

    private static func toolNames(_ row: ThinkingRow) -> [String] {
        var names: [String] = []
        for round in row.rounds {
            for call in round.calls where !names.contains(call.view.name) { names.append(call.view.name) }
            if round.calls.isEmpty {
                for request in round.requests where !names.contains(request.name) { names.append(request.name) }
            }
        }
        return names
    }

    private static func roundOf(_ round: ThinkingRound) -> String {
        L("conversation.activity.steps.roundOf", ["round": round.round ?? 0, "max": round.maxRounds.map(String.init) ?? "?"])
    }

    /// One line under the step's title, in the Steps view's words.
    static func rowSummary(_ row: ThinkingRow, _ texts: StepTextsById?) -> String {
        let last = row.last
        var parts: [String] = []
        if row.kind == "memory" {
            let recalled = row.memoryRecalled ?? 0
            parts.append(L("conversation.activity.steps.memoryKnows", ["count": row.memoryCore ?? 0]))
            parts.append(recalled > 0 ? L("conversation.activity.steps.memoryRecalled", ["count": recalled])
                         : L("conversation.activity.steps.memoryNone"))
            return parts.joined(separator: " · ")
        }
        if row.kind == "input" {
            return L(row.status == .running ? "conversation.activity.steps.waiting" : "conversation.activity.steps.asked")
        }
        if row.kind == "approval" {
            if let approval = row.approval { return L("conversation.activity.approval.outcome.\(approval.outcome)") }
            return L(row.status == .stopped ? "conversation.activity.steps.youStopped" : "conversation.activity.approval.waiting")
        }
        if row.kind == "coding", let coding = row.coding { return codingSummary(coding) }
        if row.status == .running, last.status != .running {
            let running = last.calls.filter { $0.view.status == .running }
            if row.rounds.count > 1, last.round != nil { parts.append(roundOf(last)) }
            var tools: [String] = []
            for call in running.isEmpty ? last.calls : running where !tools.contains(call.view.name) { tools.append(call.view.name) }
            parts.append(L("conversation.activity.steps.runningTools", ["tools": tools.joined(separator: ", ")]))
            return parts.joined(separator: " · ")
        }
        if last.status == .running {
            if row.rounds.count > 1, last.round != nil { parts.append(roundOf(last)) }
            parts.append(L(last.writing || last.liveText != nil ? "conversation.activity.steps.writing" : "conversation.activity.steps.thinking"))
            return parts.joined(separator: " · ")
        }
        if last.status == .failed { return L("conversation.activity.steps.failed") }
        if last.status == .stopped {
            return L(last.writing || last.liveText != nil ? "conversation.activity.steps.stoppedWriting" : "conversation.activity.steps.stopped")
        }
        let tools = toolNames(row)
        if row.rounds.count > 1 || !tools.isEmpty {
            let used = last.round ?? row.rounds.count
            parts.append(last.maxRounds.map { L("conversation.activity.steps.roundsOf", ["count": used, "max": $0]) }
                ?? L("conversation.activity.steps.rounds", ["count": used]))
            if !tools.isEmpty { parts.append(tools.joined(separator: ", ")) }
        }
        let value = responseFields(responseText(row, texts), row.fields, partial: true)
            .map { Dictionary($0, uniquingKeysWith: { first, _ in first }) }
        let choice = row.fields?.first { field in
            guard field.type == "choice", let picked = value?[field.key] else { return false }
            return (field.choices ?? []).isEmpty || field.choices!.contains(plain(picked))
        }
        let list = row.fields?.first { $0.type == "list" && value?[$0.key]?.array != nil }
        if let choice, let picked = value?[choice.key] {
            parts.append("\(choice.key) = \(plain(picked))")
        } else if let list, let items = value?[list.key]?.array, parts.isEmpty {
            parts.append("\(items.count) \((list.label.flatMap { $0.isEmpty ? nil : $0 } ?? list.key).lowercased())")
        } else if parts.isEmpty {
            let said = responseText(row, texts)?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let said, !said.isEmpty, value == nil, said.utf16.count <= 60, !said.contains("\n") {
                parts.append(said)
            } else if let saves = row.saves, saves != "generated_response" {
                parts.append(L("conversation.activity.steps.savedAs", ["key": saves]))
            } else {
                switch last.outcome {
                case "answer", "structured": parts.append(L("conversation.activity.steps.wroteResponse"))
                case "empty": parts.append(L("conversation.activity.steps.noResponse"))
                default: parts.append(L("conversation.activity.steps.wroteOutput"))
                }
            }
        }
        var line = parts.joined(separator: " · ")
        if let to = row.route?.to, !to.isEmpty { line += " → \(to)" }
        return line
    }

    /// The last part of a path: enough to name a file in a summary line.
    private static func fileName(_ path: String?) -> String {
        (path ?? "").split(separator: "/").last.map(String.init) ?? ""
    }

    /// A coding step's line: what it's doing now, or how it ended.
    static func codingSummary(_ coding: ThinkingCoding) -> String {
        switch coding.ending {
        case .running:
            let last = coding.events.last { $0.type != "usage" && $0.type != "final" }
            if last?.type == "command", last?.status == "started" {
                return L("conversation.activity.coding.running", ["command": last?.command ?? ""])
            }
            if last?.type == "file_edit" { return L("conversation.activity.coding.editing", ["file": fileName(last?.path)]) }
            if last?.type == "file_read" { return L("conversation.activity.coding.reading", ["file": fileName(last?.path)]) }
            return L("conversation.activity.coding.working")
        case .stopped:
            return L("conversation.activity.steps.stopped")
        case .disconnected:
            return L("conversation.activity.coding.disconnected")
        case .timeLimit:
            return L("conversation.activity.coding.timeLimit")
        case .failed:
            return codingError(coding)
        case .finished:
            let files = coding.filesChangedCount ?? coding.filesChanged.count
            if files == 0 { return L("conversation.activity.coding.changedNothing") }
            return L("conversation.activity.coding.changed", [
                "count": files,
                "added": coding.filesChanged.reduce(0) { $0 + $1.added },
                "removed": coding.filesChanged.reduce(0) { $0 + $1.removed },
            ])
        }
    }

    /// A failed coding step's message: the log's error already reads in the app's words.
    static func codingError(_ coding: ThinkingCoding) -> String {
        coding.error ?? L("conversation.activity.steps.failed")
    }

    /// Who a CLI's usage is billed to: the person's own sign-in or API key, never us. OpenCode runs
    /// only its free models, so no one is billed.
    static func billedTo(_ agent: String?) -> String {
        switch agent {
        case "claude-code": return L("conversation.activity.coding.billedClaude")
        case "codex": return L("conversation.activity.coding.billedCodex")
        case "opencode": return L("conversation.activity.coding.billedOpenCode")
        default: return L("conversation.activity.coding.billedOwn")
        }
    }

    /// "18,200 tokens in · 950 out · $0.06": the input counts the cache reads and writes too.
    static func codingUsage(_ usage: ActivityCodingUsage) -> String {
        let tokensIn = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
        func grouped(_ n: Int) -> String { NumberFormatter.localizedString(from: NSNumber(value: n), number: .decimal) }
        var line = L("conversation.activity.coding.tokens", ["input": grouped(tokensIn), "output": grouped(usage.outputTokens ?? 0)])
        if let cost = usage.costUsd {
            line += " · $" + String(format: cost < 0.01 ? "%.4f" : "%.2f", cost)
        }
        return line
    }

    /// An MCP call's tool name reads mcp__<server>__<tool>.
    static func mcpParts(_ tool: String?) -> (server: String, tool: String)? {
        guard let tool, let regex = try? NSRegularExpression(pattern: "^mcp__(.+?)__(.+)$"),
              let match = regex.firstMatch(in: tool, range: NSRange(tool.startIndex..., in: tool)),
              let server = Range(match.range(at: 1), in: tool), let name = Range(match.range(at: 2), in: tool) else { return nil }
        return (String(tool[server]), String(tool[name]))
    }

    /// A JSON value as `String(value)` writes it on the web.
    static func plain(_ value: JSONValue) -> String {
        switch value {
        case .string(let text): return text
        case .number(let number): return number
        case .bool(let flag): return flag ? "true" : "false"
        case .null: return "null"
        default: return value.jsonString
        }
    }

    /// What a prompt's preview shows: its prose without the JSON it carries or the run's ids, blank
    /// lines collapsed, and the steps whose data it folded away ("Plus what Align wrote").
    static func promptPreview(_ text: String, inputs: [ActivityPromptInput]) -> (prose: String, plus: String?, folded: Bool) {
        let parts = promptParts(text, inputs: inputs)
        let prose = parts.compactMap { part -> String? in
            if case .text(let text) = part { return text }
            return nil
        }
        .joined(separator: "\n")
        .components(separatedBy: "\n")
        .map(withoutIds)
        .filter { !$0.isEmpty }
        .joined(separator: "\n")
        var data: [String?] = []
        for part in parts {
            if case .data(let name) = part, !data.contains(name) { data.append(name) }
        }
        let plus = data.isEmpty ? nil : L("conversation.activity.steps.plus", ["what": data.map { name in
            name.map { L("conversation.activity.steps.dataFrom", ["name": $0]) } ?? L("conversation.activity.steps.data")
        }.joined(separator: ", ")])
        return (prose, plus, !data.isEmpty)
    }

    static func inputChip(_ input: ActivityPromptInput) -> String {
        switch input.from {
        case "question": return L("conversation.activity.steps.chipQuestion")
        case "item": return L("conversation.activity.steps.chipItem")
        case "memory": return L("conversation.activity.steps.chipMemory")
        case "history": return L("conversation.activity.steps.chipHistory")
        default: return L("conversation.activity.steps.chipFrom", ["name": input.name ?? input.node ?? input.key])
        }
    }

    /// "Round 2 of 12"; a running round with no cap yet borrows an earlier round's.
    static func roundLabel(_ row: ThinkingRow, _ round: ThinkingRound, index: Int) -> String {
        let n = round.round ?? index + 1
        return (round.maxRounds ?? row.rounds.first { $0.maxRounds != nil }?.maxRounds)
            .map { L("conversation.activity.round.label", ["round": n, "max": $0]) }
            ?? L("conversation.activity.round.labelNoMax", ["round": n])
    }

    /// What a round did, beside its "Round 2 of 12" label.
    static func roundWhat(_ round: ThinkingRound) -> String {
        if round.status == .running {
            return L(round.writing ? "conversation.activity.steps.writing" : "conversation.activity.steps.thinking")
        }
        switch round.outcome {
        case "tool_calls":
            var tools: [String] = []
            for request in round.requests where !tools.contains(request.name) { tools.append(request.name) }
            return L("conversation.activity.steps.roundAsked", ["tools": tools.joined(separator: ", ")])
        case "answer": return L("conversation.activity.steps.wroteResponse")
        default: return L("conversation.activity.steps.wroteOutput")
        }
    }

    static func laneLabel(_ lane: ThinkingLane) -> String {
        L("conversation.activity.lane.\(lane.rawValue)")
    }

    /// "atomic_claims" → "Atomic claims", for a field the node didn't label.
    static func labelFromKey(_ key: String) -> String {
        let words = key.replacingOccurrences(of: "[_-]+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        return words.prefix(1).uppercased() + words.dropFirst()
    }

    /// The header's summary: the steps and tool calls a finished run made, the steps so far live.
    static func stepsSummary(_ view: ActivityView, run: ThinkingRun, parts: [String]) -> [String] {
        let steps = run.rows.count
        let calls = toolCallCount(run)
        if view.status == .live {
            return Array(parts.prefix(1))
                + (steps > 0 ? [L("conversation.activity.steps.soFar", ["count": steps])] : [])
                + Array(parts.dropFirst())
        }
        return (steps > 0 ? [L("conversation.activity.steps.count", ["count": steps])] : [])
            + parts
            + (calls > 0 ? [L("conversation.activity.steps.toolCalls", ["count": calls])] : [])
    }

    /// The Story's number and title of the step a step id belongs to (its own or its tool
    /// calls'), counted without the memory row.
    static func stepOf(_ run: ThinkingRun, stepId: String) -> (n: Int, title: String)? {
        let steps = run.rows.filter { $0.kind != "memory" }
        guard let index = steps.firstIndex(where: { row in
            row.rounds.contains { $0.stepId == stepId || $0.calls.contains { $0.stepId == stepId } }
        }) else { return nil }
        return (index + 1, rowTitle(steps[index]))
    }

    /// Files the run made and attached to the reply: each finished document call's artifacts.
    static func attachmentCount(_ run: ThinkingRun) -> Int {
        let calls: [ThinkingCall] = run.rows.flatMap { $0.rounds.flatMap(\.calls) }
        var count = 0
        for call in calls where call.lane == .documents && call.view.status == .done {
            count += max(1, call.raw?.artifacts.count ?? 0)
        }
        return count
    }

    /// Tool calls other than searches (the searches have their own count).
    static func toolCallCount(_ run: ThinkingRun) -> Int {
        run.rows.reduce(0) { n, row in
            n + row.rounds.reduce(0) { m, round in m + round.calls.filter { $0.view.name != "web_search" }.count }
        }
    }
}

extension AppTheme {
    /// The agent maker's color for a step's node type (DEFAULT_NODE_TYPE_INFOS), else its kind's.
    static func nodeColor(kind: String, nodeType: String?) -> Color {
        switch nodeType {
        case "GENERATION", "QUERY_ANALYZER", "QUERY_REWRITER", "RESULT_RANKER", "RESPONSE_GENERATOR": return accentViolet
        case "MEMORY": return accentAmber
        case "TOOL_EXECUTOR": return danger
        case "HUMAN_INPUT", "APPROVAL": return accentTeal
        case "CODING_AGENT": return accentFuchsia
        case "FOR_EACH": return primary
        case "PARALLEL", "LOOP", "ROUTE": return accentGreen
        default:
            switch kind {
            case "memory": return accentAmber
            case "input", "approval": return accentTeal
            case "coding": return accentFuchsia
            default: return accentViolet
            }
        }
    }

    /// The status bar's lane colors: the agent maker's node colors for Memory, Reasoning and
    /// Asked you, one accent per tool family otherwise.
    static func lane(_ lane: ThinkingLane) -> Color {
        switch lane {
        case .memory: return accentAmber
        case .reasoning: return accentViolet
        case .search: return primary
        case .knowledge: return accentGreen
        case .subagent: return accentRose
        case .files: return accentIndigo
        case .documents: return accentOrange
        case .todos: return accentLime
        case .similarity: return accentCyan
        case .turns: return accentGold
        case .human: return accentTeal
        case .coding: return accentFuchsia
        case .other: return textMuted
        case .failed: return danger
        }
    }

    /// Facts under an item and meta lines: a step quieter than body text.
    static let textSecondary = Color(uiColor: UIColor { AppTheme.UI.textPrimary.resolvedColor(with: $0).withAlphaComponent(0.78) })
}
