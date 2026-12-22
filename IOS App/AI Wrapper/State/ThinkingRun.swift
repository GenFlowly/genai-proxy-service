import Foundation

/// activity log → the thinking panel's steps (the component library's thinking.ts): one row per
/// run of a step the agent maker shows (an LLM, Memory or Human input step), in run order, and
/// the run's time as a series of segments. Flow steps (For each, Parallel, Loop, Route) never get
/// a row: a step a For each ran per item is one row per item, a Loop pass is in the step's title,
/// a route folds into the step before it, and a Tools step's calls belong to the round that asked
/// for them. Pure, like reduceActivity: everything comes from the log, so both clients derive the
/// same rows from the same fixtures (ActivityReducerTests).

/// The lanes of the status bar: what one stretch of the run's time was spent on.
enum ThinkingLane: String, CaseIterable {
    case memory, reasoning, search, knowledge, subagent, files, documents, todos, similarity, turns, human, coding, other, failed
}

/// Which lane a tool's calls count in. A tool missing here is "other".
let thinkingToolLanes: [String: ThinkingLane] = [
    "web_search": .search,
    "search_knowledge_base": .knowledge,
    "spawn_agent": .subagent,
    "fs_read": .files,
    "fs_write": .files,
    "fs_list": .files,
    "generate_pdf": .documents,
    "document": .documents,
    "write_todos": .todos,
    "similarity": .similarity,
    "read_conversation_turn": .turns,
    "ask_user": .human,
    "search_memories": .memory,
]

func laneOfTool(_ name: String) -> ThinkingLane {
    thinkingToolLanes[name] ?? .other
}

struct ThinkingCall: Equatable, Identifiable {
    /// The Tools step that ran it (its Evidence group).
    var stepId: String
    var view: ActivityCallView
    /// The call as the log holds it: its arguments and, for its author, its details.
    var raw: ActivityToolCall?
    var lane: ThinkingLane

    var id: String { "\(stepId)/\(view.key)" }
}

/// A step's text as the log holds it: its first characters and, when cut, its whole length.
struct ThinkingText: Equatable {
    var text: String
    var chars: Int?
}

struct ThinkingPrompt: Equatable {
    var text: String
    var chars: Int?
    var inputs: [ActivityPromptInput]
    /// Earlier conversation messages sent before it.
    var history: Int
}

struct ThinkingRound: Equatable, Identifiable {
    var stepId: String
    /// 1-based round of a step that called tools; nil for a single call.
    var round: Int?
    var maxRounds: Int?
    var status: ActivityStepStatus
    var durationMs: Int?
    var outcome: String?
    /// What the model said before it called its tools.
    var reasoning: String?
    var requests: [ActivityToolRequest]
    var calls: [ThinkingCall]
    var budgetUsed: Int?
    var budgetMax: Int?
    var todos: [TodoItem]?
    var prompt: ThinkingPrompt?
    /// The response's first characters as the log holds them (author only).
    var response: ThinkingText?
    /// What a running round has written so far.
    var liveText: ThinkingText?
    /// It is writing text that is not a tool call.
    var writing: Bool
    var error: String?
    /// The run paused here for a person's reply.
    var interrupted: Bool

    var id: String { stepId }
}

/// How a coding agent's step ended, in the words the panel shows.
enum ThinkingCodingEnding: Equatable {
    case running, finished, failed, stopped, disconnected, timeLimit
}

/// The failure codes of a coding step that are endings of their own.
private let codingEndings: [String: ThinkingCodingEnding] = [
    "CODING_AGENT_STOPPED": .stopped,
    "CODING_AGENT_DISCONNECTED": .disconnected,
    "CODING_AGENT_TIME_LIMIT": .timeLimit,
]

/// What a coding agent did in its step: its events in order, and how it ended.
struct ThinkingCoding: Equatable {
    var agent: String?
    var workspace: String?
    var model: String?
    var events: [ActivityCodingEvent]
    var ending: ThinkingCodingEnding
    /// The final answer, or its start (with its whole length in `answerChars`).
    var answer: String?
    var answerChars: Int?
    var filesChanged: [ActivityFileChange]
    var filesChangedCount: Int?
    var usage: ActivityCodingUsage?
    var exitStatus: Int?
    /// Why it failed, in the app's wording (its code already translated).
    var error: String?
    var errorCode: String?
}

struct ThinkingReader: Equatable {
    var node: String
    var name: String
}

struct ThinkingRow: Equatable, Identifiable {
    /// The id of the row's first step.
    var id: String
    var node: String
    /// llm | memory | input | approval | coding
    var kind: String
    var nodeType: String?
    var name: String
    /// The For each item this step ran for.
    var itemLabel: String?
    /// The Loop pass this step ran in.
    var pass: (n: Int, of: Int?)?
    var status: ActivityStepStatus
    var startAt: Int?
    var durationMs: Int?
    var rounds: [ThinkingRound]
    var fields: [ActivityOutputField]?
    var saves: String?
    /// Later steps whose prompt used what this one wrote.
    var readers: [ThinkingReader]
    /// Where the run went next, when this step (or the Route step after it) chose.
    var route: ActivityRoute?
    var memoryCore: Int?
    var memoryRecalled: Int?
    /// The memories' texts, for the turn's author only.
    var memoryTexts: (core: [String], recalled: [String])?
    /// An Approval step, once the person answered (or didn't in time).
    var approval: ThinkingApproval?
    /// A Coding agent step: what its CLI did and how it ended.
    var coding: ThinkingCoding?

    /// The final round: what the step ended with.
    var last: ThinkingRound { rounds[rounds.count - 1] }

    static func == (lhs: ThinkingRow, rhs: ThinkingRow) -> Bool {
        lhs.id == rhs.id && lhs.node == rhs.node && lhs.kind == rhs.kind && lhs.nodeType == rhs.nodeType
            && lhs.name == rhs.name && lhs.itemLabel == rhs.itemLabel
            && lhs.pass?.n == rhs.pass?.n && lhs.pass?.of == rhs.pass?.of
            && lhs.status == rhs.status && lhs.startAt == rhs.startAt && lhs.durationMs == rhs.durationMs
            && lhs.rounds == rhs.rounds && lhs.fields == rhs.fields && lhs.saves == rhs.saves
            && lhs.readers == rhs.readers && lhs.route == rhs.route
            && lhs.memoryCore == rhs.memoryCore && lhs.memoryRecalled == rhs.memoryRecalled
            && lhs.memoryTexts?.core == rhs.memoryTexts?.core && lhs.memoryTexts?.recalled == rhs.memoryTexts?.recalled
            && lhs.approval == rhs.approval && lhs.coding == rhs.coding
    }
}

/// How an Approval step ended: the person's decision (approved | changes | rejected |
/// no_reply), its round, what was asked and shown, and the note and the step a change went to.
struct ThinkingApproval: Equatable {
    var outcome: String
    var round: Int
    var maxRounds: Int?
    var question: String
    var shown: String
    var note: String?
    var sentBack: String?

    init?(_ end: ActivityEvent?) {
        guard let end, end.kind == "approval", !end.interrupted, let outcome = end.outcome else { return nil }
        self.outcome = outcome
        round = end.round ?? 1
        maxRounds = end.maxRounds
        question = end.question ?? ""
        shown = end.shown ?? ""
        note = end.note
        sentBack = end.sentBack
    }
}

struct ThinkingSegment: Equatable {
    var lane: ThinkingLane
    /// What ran: a step's or a tool's name.
    var name: String
    var startMs: Double
    var endMs: Double
    var running: Bool
    /// For a tool call: its query, task or file.
    var detail: String?
    var resultCount: Int?
}

struct ThinkingLegendEntry: Equatable {
    var lane: ThinkingLane
    var ms: Double
    var running: Bool
}

struct ThinkingTimeline: Equatable {
    var totalMs: Double
    var segments: [ThinkingSegment]
    /// Lanes in the order they first appear, each with its wall-clock time.
    var legend: [ThinkingLegendEntry]
}

struct ThinkingRun: Equatable {
    var rows: [ThinkingRow]
    var timeline: ThinkingTimeline?
    /// Steps the agent may still run, in graph order (live only).
    var pending: [ActivityPlannedStep]
}

private final class StepFacts {
    let id: String
    let kind: String
    let node: String
    let name: String
    var start: ActivityEvent?
    var end: ActivityEvent?
    let startAt: Int?
    var writing = false
    var calls: [(key: String, call: ActivityToolCall)] = []
    var prompt: ThinkingPrompt?
    var liveText: ThinkingText?
    /// A coding step's events, by sequence number (a batch may be sent twice).
    var coding: [Int: ActivityCodingEvent] = [:]

    init(id: String, kind: String, node: String, name: String, startAt: Int?) {
        self.id = id
        self.kind = kind
        self.node = node
        self.name = name
        self.startAt = startAt
    }

    /// Steps a For each, Parallel or Loop ran together share a row group.
    var placeKey: String {
        guard let e = start ?? end else { return "" }
        if let forEach = e.forEach { return "f:\(forEach)#\(e.branch.map(String.init) ?? "")" }
        if let parallel = e.parallel { return "p:\(parallel)#\(e.branch.map(String.init) ?? "")" }
        if let loop = start?.loop { return "l:\(loop)#\(start?.pass.map(String.init) ?? "")" }
        return ""
    }

    func status(turnOver: Bool, stopped: Bool) -> ActivityStepStatus {
        if let end {
            if let error = end.error, !error.isEmpty { return end.errorCode == "CODING_AGENT_STOPPED" ? .stopped : .failed }
            if end.interrupted { return stopped ? .stopped : .done }
            return .done
        }
        if !turnOver { return .running }
        return stopped ? .stopped : .failed
    }

    func span(now: Int?, lastAt: Int) -> (start: Int, end: Int)? {
        guard let startAt else { return nil }
        let endAt = end?.at ?? end?.durationMs.map { startAt + $0 } ?? (now ?? lastAt)
        return (startAt, max(startAt, endAt))
    }

    func duration(now: Int?, lastAt: Int) -> Int? {
        if let ms = end?.durationMs { return ms }
        return span(now: now, lastAt: lastAt).map { $0.end - $0.start }
    }

    var rawCalls: [ActivityToolCall] {
        end?.calls ?? calls.map(\.call)
    }
}

private func trimmedString(_ value: JSONValue?) -> String? {
    guard let text = value?.string?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
    return text
}

private func callDetail(_ call: ThinkingCall) -> String? {
    for key in ["query", "path", "title", "purpose"] {
        if let value = trimmedString(call.raw?.args?[key]) { return value }
    }
    return call.view.query
}

/// The run's step rows and its time series, from its activity log.
/// - Parameters:
///   - isLive: the reply is still streaming; once it isn't, the run is over even without a turn.end.
///   - nowMs: milliseconds since the turn started: now while live, or where the clock stood when
///     the reply stopped being live.
///   - stopReason: the message's stop reason; "cancelled" means the person stopped it.
func thinkingRun(
    _ events: [ActivityEvent],
    view: ActivityView,
    isLive: Bool? = nil,
    nowMs: Int? = nil,
    stopReason: String? = nil
) -> ThinkingRun {
    var steps: [StepFacts] = []
    var byId: [String: StepFacts] = [:]
    var routes: [(afterStep: Int, route: ActivityRoute)] = []
    var turnOver = false
    var lastAt = 0
    var planned: [ActivityPlannedStep] = []

    func factsFor(_ event: ActivityEvent, at: Int?) -> StepFacts? {
        guard let id = event.id else { return nil }
        if let step = byId[id] { return step }
        let step = StepFacts(id: id, kind: event.kind ?? "llm", node: event.node ?? id, name: event.name ?? id, startAt: at)
        byId[id] = step
        steps.append(step)
        return step
    }

    for event in events {
        if let at = event.at { lastAt = max(lastAt, at) }
        switch event.type {
        case .stepStart:
            factsFor(event, at: event.at)?.start = event
        case .stepPrompt:
            if let id = event.id, let step = byId[id] {
                step.prompt = ThinkingPrompt(text: event.prompt ?? "", chars: event.chars,
                                             inputs: event.inputs ?? [], history: event.history ?? 0)
            }
        case .stepText:
            if let id = event.id, let step = byId[id] { step.liveText = ThinkingText(text: event.text ?? "", chars: event.chars) }
        case .stepProgress, .stepWriting:
            if let id = event.id, let step = byId[id] { step.writing = true }
        case .stepCalling:
            if let id = event.id, let step = byId[id] { step.writing = false }
        case .stepCall:
            if let id = event.id, let step = byId[id], let call = event.call {
                let key = call.id ?? "\(call.seq ?? step.calls.count + 1)"
                if let index = step.calls.firstIndex(where: { $0.key == key }) {
                    step.calls[index].call = call
                } else {
                    step.calls.append((key, call))
                }
            }
        case .stepEnd:
            factsFor(event, at: nil)?.end = event
        case .stepRoute:
            routes.append((steps.count, ActivityRoute(key: nil, value: event.path ?? "", to: event.toName ?? event.to ?? "")))
        case .turnStart:
            planned = event.plannedSteps ?? []
        case .turnEnd:
            turnOver = true
        case .stepCoding:
            if let id = event.id, let step = byId[id] {
                for e in event.codingEvents ?? [] { step.coding[e.seq] = e }
            }
        case .stepBranch, .stepSources:
            break
        }
    }

    // Steps still open run to the clock: now while live, or when the reply stopped. A turn that
    // logged its end needs no clock.
    let clockMs: Int? = turnOver ? nil : nowMs.map { max($0, lastAt) }
    if isLive == false { turnOver = true }
    let stopped = stopReason == "cancelled"
    var viewsByStep: [String: [ActivityCallView]] = [:]
    for group in view.evidence { viewsByStep[group.stepId] = group.calls }

    var rows: [ThinkingRow] = []
    /// The open row a step of a place group continues, by node + place.
    var openRows: [String: Int] = [:]
    /// The row each step went into, by step index.
    var rowOfStep: [Int?] = Array(repeating: nil, count: steps.count)

    func awaitingCalls(_ round: ThinkingRound) -> Bool { round.outcome == "tool_calls" && round.calls.isEmpty }

    for (index, step) in steps.enumerated() {
        if step.kind == "tools" {
            let owner = rows.indices.reversed().first { i in
                rows[i].kind == "llm" && byId[rows[i].id]?.placeKey == step.placeKey && rows[i].rounds.contains(where: awaitingCalls)
            } ?? rows.indices.reversed().first { rows[$0].kind == "llm" }
            rowOfStep[index] = owner
            guard let owner else { continue }
            let views = viewsByStep[step.id] ?? []
            let raws = step.rawCalls
            let roundIndex = rows[owner].rounds.firstIndex(where: awaitingCalls) ?? rows[owner].rounds.count - 1
            rows[owner].rounds[roundIndex].calls = views.enumerated().map { i, v in
                let raw = raws.first { $0.seq != nil && $0.seq == v.seq } ?? (i < raws.count ? raws[i] : nil)
                return ThinkingCall(stepId: step.id, view: v, raw: raw, lane: v.status == .failed ? .failed : laneOfTool(v.name))
            }
            // The model's round is over but its calls still run: the step runs.
            if step.end == nil, !turnOver { rows[owner].status = .running }
            if step.end == nil, turnOver, stopped, rows[owner].status == .done { rows[owner].status = .stopped }
            if let span = step.span(now: clockMs, lastAt: lastAt), let startAt = rows[owner].startAt {
                rows[owner].durationMs = max(rows[owner].durationMs ?? 0, span.end - startAt)
            }
            if let used = step.end?.budgetUsed, let max = step.end?.budgetMax {
                rows[owner].rounds[roundIndex].budgetUsed = used
                rows[owner].rounds[roundIndex].budgetMax = max
            }
            if let todos = step.end?.todos { rows[owner].rounds[roundIndex].todos = todos }
            if step.end?.interrupted == true { rows[owner].rounds[roundIndex].interrupted = true }
            continue
        }

        let status = step.status(turnOver: turnOver, stopped: stopped)
        let end = step.end
        let round = ThinkingRound(
            stepId: step.id,
            round: end?.round,
            maxRounds: end?.maxRounds,
            status: status,
            durationMs: step.duration(now: clockMs, lastAt: lastAt),
            outcome: end?.outcome,
            reasoning: end?.reasoning,
            requests: end?.toolCalls ?? [],
            calls: [],
            prompt: step.prompt ?? end?.developerPrompt.flatMap { $0.isEmpty ? nil : ThinkingPrompt(text: $0, inputs: [], history: 0) },
            response: end?.developerResponse.flatMap { $0.isEmpty ? nil : ThinkingText(text: $0, chars: end?.developerResponseChars) },
            liveText: end == nil ? step.liveText : nil,
            writing: step.writing,
            error: end?.error.flatMap { $0.isEmpty ? nil : $0 },
            interrupted: end?.interrupted ?? false
        )

        let key = "\(step.node)|\(step.placeKey)"
        // A tool loop's next round, or a step resuming after the person replied.
        if let open = openRows[key],
           (step.kind == "llm" && rows[open].last.outcome == "tool_calls")
            || (rows[open].kind == step.kind && rows[open].last.interrupted) {
            rows[open].rounds.append(round)
            rows[open].status = round.status
            if let openStart = rows[open].startAt, let stepStart = step.startAt {
                rows[open].durationMs = (step.span(now: clockMs, lastAt: lastAt)?.end ?? stepStart) - openStart
            } else {
                rows[open].durationMs = (rows[open].durationMs ?? 0) + (round.durationMs ?? 0)
            }
            if let route = end?.route { rows[open].route = route }
            if let approval = ThinkingApproval(end) { rows[open].approval = approval }
            rowOfStep[index] = open
            continue
        }

        let start = step.start
        let place = start ?? end
        let isMemory = step.kind == "memory"
        var row = ThinkingRow(
            id: step.id,
            node: step.node,
            kind: step.kind,
            nodeType: start?.nodeType,
            name: step.name,
            itemLabel: (place?.forEach != nil || place?.parallel != nil) ? readableLabel(place?.label) : nil,
            pass: nil,
            status: status,
            startAt: step.startAt,
            durationMs: round.durationMs,
            rounds: [round],
            fields: start?.fields,
            saves: start?.saves,
            readers: [],
            route: end?.route,
            memoryCore: isMemory ? (end?.countsCore ?? 0) : nil,
            memoryRecalled: isMemory ? (end?.countsRecalled ?? 0) : nil
        )
        if let start, start.loop != nil, let n = start.pass { row.pass = (n, start.passes) }
        if isMemory, let end, end.memoriesCore != nil || end.memoriesRecalled != nil {
            row.memoryTexts = (end.memoriesCore ?? [], end.memoriesRecalled ?? [])
        }
        row.approval = ThinkingApproval(end)
        if step.kind == "coding" { row.coding = codingOf(step, status: status) }
        rows.append(row)
        rowOfStep[index] = rows.count - 1
        if step.kind == "llm" || end?.interrupted == true { openRows[key] = rows.count - 1 }
    }

    // A Route step's choice belongs to the step that ran just before it.
    for (afterStep, route) in routes {
        for i in stride(from: afterStep - 1, through: 0, by: -1) {
            if let row = rowOfStep[i] {
                if rows[row].route == nil {
                    rows[row].route = route
                } else {
                    rows[row].route?.to = route.to
                }
                break
            }
        }
    }

    // Who read what each step wrote: the steps whose prompt named it as a source.
    for i in rows.indices {
        let inputs = rows[i].rounds.first?.prompt?.inputs ?? []
        for input in inputs where input.from == "step" {
            guard let node = input.node else { continue }
            for writer in rows.indices where writer < i && rows[writer].node == node {
                if !rows[writer].readers.contains(where: { $0.node == rows[i].node }) {
                    rows[writer].readers.append(ThinkingReader(node: rows[i].node, name: rows[i].name))
                }
            }
        }
    }

    let started = Set(steps.map(\.node))
    let pending = turnOver ? [] : planned.filter { !started.contains($0.node) && $0.kind != "tools" }

    return ThinkingRun(
        rows: rows,
        timeline: timelineOf(steps, rows: rows, rowOfStep: rowOfStep, viewsByStep: viewsByStep,
                             nowMs: clockMs, lastAt: lastAt, turnOver: turnOver),
        pending: pending
    )
}

/// A coding step's events in order, and how it ended.
private func codingOf(_ step: StepFacts, status: ActivityStepStatus) -> ThinkingCoding {
    let start = step.start
    let end = step.end
    let events = step.coding.values.sorted { $0.seq < $1.seq }
    let final = events.last { $0.type == "final" }
    let ending: ThinkingCodingEnding
    if let end, !(end.error ?? "").isEmpty {
        ending = codingEndings[end.errorCode ?? ""] ?? .failed
    } else if end != nil {
        ending = .finished
    } else {
        ending = status == .running ? .running : status == .stopped ? .stopped : .failed
    }
    return ThinkingCoding(
        agent: start?.agent ?? end?.agent,
        workspace: start?.workspace,
        model: start?.model,
        events: events,
        ending: ending,
        answer: end?.response ?? final?.text,
        answerChars: end?.responseChars,
        filesChanged: end?.filesChanged ?? [],
        filesChangedCount: end?.filesChangedCount,
        usage: end?.usage,
        exitStatus: end?.exitStatus,
        error: end?.error.flatMap { $0.isEmpty ? nil : $0 },
        errorCode: end?.errorCode
    )
}

/// Sorted by start; ties keep their order, as the web's stable sort does.
private func byStart(_ segments: [ThinkingSegment]) -> [ThinkingSegment] {
    segments.enumerated()
        .sorted { $0.element.startMs != $1.element.startMs ? $0.element.startMs < $1.element.startMs : $0.offset < $1.offset }
        .map(\.element)
}

/// Steps of one lane that overlap in time draw as one segment.
private func mergeSegments(_ segments: [ThinkingSegment]) -> [ThinkingSegment] {
    var out: [ThinkingSegment] = []
    for segment in byStart(segments) {
        if let last = out.lastIndex(where: { $0.lane == segment.lane }), segment.startMs < out[last].endMs {
            out[last].endMs = max(out[last].endMs, segment.endMs)
            out[last].running = out[last].running || segment.running
            if out[last].name != segment.name { out[last].name = "\(out[last].name) + \(segment.name)" }
            continue
        }
        out.append(segment)
    }
    return byStart(out)
}

private func unionMs(_ segments: [ThinkingSegment]) -> Double {
    var total: Double = 0
    var start: Double = -1
    var end: Double = -1
    for s in byStart(segments) {
        if s.startMs > end {
            if end > start { total += end - start }
            start = s.startMs
            end = s.endMs
        } else {
            end = max(end, s.endMs)
        }
    }
    if end > start { total += end - start }
    return total
}

private func timelineOf(
    _ steps: [StepFacts],
    rows: [ThinkingRow],
    rowOfStep: [Int?],
    viewsByStep: [String: [ActivityCallView]],
    nowMs: Int?,
    lastAt: Int,
    turnOver: Bool
) -> ThinkingTimeline? {
    var segments: [ThinkingSegment] = []
    for (index, step) in steps.enumerated() {
        guard let span = step.span(now: nowMs, lastAt: lastAt) else { continue }
        let running = step.end == nil && !turnOver
        let failed = !(step.end?.error ?? "").isEmpty
        if step.kind == "tools" {
            let views = viewsByStep[step.id] ?? []
            let raws = step.rawCalls
            let shown = views.filter { $0.status != .skipped && $0.status != .denied }
            guard !shown.isEmpty else { continue }
            let weights = shown.map { Double(max($0.durationMs ?? 0, 60)) }
            let total = weights.reduce(0, +)
            let width = Double(max(span.end - span.start, 60))
            var at = Double(span.start)
            for (i, v) in shown.enumerated() {
                let w = width * weights[i] / total
                let call = ThinkingCall(stepId: step.id, view: v, raw: raws.first { $0.seq != nil && $0.seq == v.seq },
                                        lane: v.status == .failed ? .failed : laneOfTool(v.name))
                segments.append(ThinkingSegment(lane: call.lane, name: v.name, startMs: at, endMs: at + w,
                                                running: v.status == .running, detail: callDetail(call),
                                                resultCount: v.resultCount))
                at += w
            }
            continue
        }
        let lane: ThinkingLane = failed ? .failed : step.kind == "memory" ? .memory
            : (step.kind == "input" || step.kind == "approval") ? .human
            : step.kind == "coding" ? .coding : .reasoning
        let label = rowOfStep[index].flatMap { rows[$0].itemLabel }
        segments.append(ThinkingSegment(lane: lane, name: label.map { "\(step.name) · \($0)" } ?? step.name,
                                        startMs: Double(span.start), endMs: Double(span.end), running: running))
    }
    guard !segments.isEmpty else { return nil }
    let merged = mergeSegments(segments)
    let totalMs = ([Double(lastAt), Double(nowMs ?? 0)] + merged.map(\.endMs)).max() ?? 0
    var order: [ThinkingLane] = []
    for s in merged where !order.contains(s.lane) { order.append(s.lane) }
    return ThinkingTimeline(
        totalMs: totalMs,
        segments: merged,
        legend: order.map { lane in
            let of = merged.filter { $0.lane == lane }
            return ThinkingLegendEntry(lane: lane, ms: unionMs(of), running: of.contains { $0.running })
        }
    )
}

private extension String {
    func replacing(pattern: String, with template: String) -> String {
        replacingOccurrences(of: pattern, with: template, options: .regularExpression)
    }
}

/// `JSON.parse`: strict JSON, the whole text one value, keys in the order written.
func strictJSON(_ text: String) -> JSONValue? {
    guard let data = text.data(using: .utf8),
          (try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])) != nil else { return nil }
    return JSONValue.parse(data)
}

/// The ids a run stamps on list items (c + 10 hex): no use to a reader.
func withoutIds(_ text: String) -> String {
    text.replacing(pattern: #"\s*\(\s*c[0-9a-f]{10}(?:\s*,\s*c[0-9a-f]{10})*\s*\)"#, with: "")
        .replacing(pattern: #"\bc[0-9a-f]{10}\b"#, with: "")
        .replacing(pattern: #"(?:\s*[,;]\s*){2,}"#, with: ", ")
        .replacing(pattern: #"^[\s,;]+|[\s,;]+$"#, with: "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

/// One part of a prompt: its prose, or a block of JSON it carries from an earlier step.
enum PromptPart: Equatable {
    case text(String)
    /// The step the block came from, when the prompt's sources say which.
    case data(name: String?)
}

private func looksLikeData(_ line: String) -> Bool {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("[") || trimmed.hasPrefix("{") else { return false }
    return trimmed.utf16.count > 40 || trimmed.hasSuffix("]") || trimmed.hasSuffix("}")
}

/// A prompt as its prose with each block of JSON it carries folded into one part naming the step
/// it came from: in order, when the prompt holds one block per earlier step it reads, else the
/// one step it reads, else none.
func promptParts(_ text: String, inputs: [ActivityPromptInput] = []) -> [PromptPart] {
    var parts: [PromptPart] = []
    var prose: [String] = []
    var inData = false
    var blocks = 0
    func isBlank(_ line: String) -> Bool { line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    for line in text.components(separatedBy: "\n") {
        if inData && !isBlank(line) { continue }
        inData = false
        if looksLikeData(line) {
            while let last = prose.last, isBlank(last) { prose.removeLast() }
            if let last = prose.last, last.range(of: #":\s*$"#, options: .regularExpression) != nil { prose.removeLast() }
            if !isBlank(prose.joined()) { parts.append(.text(prose.joined(separator: "\n"))) }
            prose = []
            parts.append(.data(name: nil))
            blocks += 1
            inData = true
            continue
        }
        prose.append(line)
    }
    if !isBlank(prose.joined()) { parts.append(.text(prose.joined(separator: "\n"))) }
    let steps = inputs.filter { $0.from == "step" && $0.name != nil }
    var names: [String] = []
    for step in steps where !names.contains(step.name!) { names.append(step.name!) }
    var block = 0
    return parts.map { part in
        switch part {
        case .text(let text):
            return .text(text.replacing(pattern: #"^\n+|\n+$"#, with: ""))
        case .data:
            let name = steps.count == blocks ? (block < steps.count ? steps[block].name : nil)
                : names.count == 1 ? names[0] : nil
            block += 1
            return .data(name: name)
        }
    }
}

/// A branch label that is its item's JSON (older runs): the item's first text.
func readableLabel(_ label: String?) -> String? {
    guard let label, label.hasPrefix("{") else { return label }
    guard let regex = try? NSRegularExpression(pattern: #""(?:[^"\\]|\\.)*"\s*:\s*"((?:[^"\\]|\\.)*)"#),
          let match = regex.firstMatch(in: label, range: NSRange(label.startIndex..., in: label)),
          let range = Range(match.range(at: 1), in: label) else { return label }
    return label[range].replacingOccurrences(of: #"\""#, with: "\"")
}

/// JSON cut off mid-stream, closed so it parses: an open string and the open objects and lists
/// are closed, a key still waiting for its value dropped.
func closePartialJson(_ text: String) -> JSONValue? {
    var inString = false
    var escaped = false
    var open: [Character] = []
    for ch in text {
        if escaped { escaped = false }
        else if inString {
            if ch == "\\" { escaped = true }
            else if ch == "\"" { inString = false }
        }
        else if ch == "\"" { inString = true }
        else if ch == "{" { open.append("}") }
        else if ch == "[" { open.append("]") }
        else if ch == "}" || ch == "]" { _ = open.popLast() }
    }
    var body = escaped ? String(text.dropLast()) : text
    if inString { body += "\"" }
    let closers = String(open.reversed())
    let pendingKey = #",?\s*"(?:[^"\\]|\\.)*"\s*:?\s*$"#
    let attempts = [
        body,
        body.replacing(pattern: #",\s*$"#, with: ""),
        body.replacing(pattern: #":\s*[^\s"{\[\]},][^,{}\[\]"]*$"#, with: ":").replacing(pattern: pendingKey, with: ""),
        body.replacing(pattern: pendingKey, with: ""),
    ]
    for attempt in attempts {
        if let value = strictJSON(attempt + closers) { return value }
    }
    return nil
}

/// A step's response as its fields when it wrote JSON; nil for prose. With `partial`, a response
/// still streaming (or stopped, or kept only as the log's excerpt) parses up to its cut.
func responseFields(_ text: String?, _ fields: [ActivityOutputField]? = nil, partial: Bool = false) -> [(String, JSONValue)]? {
    guard let text else { return nil }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("{") else { return nil }
    guard let value = strictJSON(trimmed) ?? (partial ? closePartialJson(trimmed) : nil),
          case .object(let pairs) = value else { return nil }
    if partial, let fields, !fields.isEmpty, !fields.contains(where: { field in pairs.contains { $0.0 == field.key } }) {
        return nil
    }
    return pairs
}
