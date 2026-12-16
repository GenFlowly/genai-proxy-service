import Foundation

/// activity log → what the panel shows. A port of the component library's
/// activity.reduce.ts: the same events (and the same clock) give the same view on
/// both platforms, checked against the shared fixtures in ActivityReducerTests.

enum ActivityTurnStatus: Equatable { case live, done, stopped, failed }
enum ActivityStepStatus: Equatable { case running, done, stopped, failed }
enum ActivityPhaseID: String, CaseIterable { case setup, memory, plan, search, coding, reason, answer }
enum ActivityToolFamily: Equatable { case search, knowledge, subagent, plan, files, other }
enum ActivityCallStatus: Equatable { case running, done, skipped, denied, failed, stopped }

struct ActivityPhase: Equatable {
    var id: ActivityPhaseID
    var ms: Int
    var running: Bool
}

struct ActivitySourceView: Equatable, Identifiable {
    var source: ActivitySource
    var domain: String
    /// nil while the turn runs: citations are only known once the answer exists.
    var cited: Bool?
    var stepId: String
    var callSeq: Int
    var query: String?

    var id: Int { source.index }
}

struct ActivityCallView: Equatable, Identifiable {
    var key: String
    var seq: Int
    var name: String
    var query: String?
    var purpose: String?
    var status: ActivityCallStatus
    var mode: String?
    var durationMs: Int?
    var resultCount: Int?
    var excerpt: String?
    var error: String?
    var sources: [ActivitySourceView]
    var hasDetails: Bool
    /// The person was asked first and didn't approve it: it never ran.
    var declined = false

    var id: String { key }
}

enum ActivityBeatKind: Equatable {
    case memory(core: Int, recalled: Int, textsCore: [String]?, textsRecalled: [String]?)
    case plan(round: Int, reasoning: String?, requests: [ActivityToolRequest], family: ActivityToolFamily)
    case tools(family: ActivityToolFamily, calls: [ActivityCallView], found: Int, cited: Int?,
               budgetUsed: Int?, budgetMax: Int?, todos: [TodoItem]?)
    case read(sourcesRead: Int)
    case answer(outcome: String, citedSources: [ActivitySourceView])
    case thinking(writing: Bool, name: String)
    case output(name: String, summary: String?)
    case empty(name: String)
    case input(interrupted: Bool)
}

struct ActivityBeat: Equatable, Identifiable {
    var id: String
    var status: ActivityStepStatus
    var durationMs: Int?
    var kind: ActivityBeatKind

    var typeName: String {
        switch kind {
        case .memory: return "memory"
        case .plan: return "plan"
        case .tools: return "tools"
        case .read: return "read"
        case .answer: return "answer"
        case .thinking: return "thinking"
        case .output: return "output"
        case .empty: return "empty"
        case .input: return "input"
        }
    }
}

struct ActivityEvidenceGroup: Equatable, Identifiable {
    var stepId: String
    var beatId: String
    var family: ActivityToolFamily
    var status: ActivityStepStatus
    var durationMs: Int?
    var calls: [ActivityCallView]
    var sources: [ActivitySourceView]
    var failedCalls: [ActivityCallView]
    var found: Int
    var cited: Int?

    var id: String { stepId }
}

struct ActivityDeveloperEntry: Equatable, Identifiable {
    var stepId: String
    var name: String
    var prompt: String?
    var response: String?

    var id: String { stepId }
}

enum ActivityRoundTag: String, CaseIterable { case betterQuery, wrapUp, lastRound }

/// What a round's divider says: "Round 6 of 8 · told to wrap up".
struct ActivityRoundMark: Equatable {
    var round: Int
    var tags: [ActivityRoundTag]
    /// The round wrote the answer.
    var answer: Bool
}

/// The turn's tool loop, round by round, when one step ran every model call in two or more rounds.
struct ActivityRounds: Equatable {
    var used: Int
    var max: Int?
    /// The loop reached its cap, so its last round ran without tools.
    var hitCap: Bool
    var marks: [ActivityRoundMark]
}

enum ActivityCurrent: Equatable {
    case memory, thinking, writing, input
    case search(query: String?)
    case tool(name: String)
}

struct ActivityView: Equatable {
    var status: ActivityTurnStatus
    var isEmpty: Bool
    /// False when the receipt would only show blanks and zeros (history converted
    /// without timings, a plain answer with no tools or memories).
    var hasReceipt: Bool {
        status == .live || totalMs != nil || searchesUsed > 0 || sourcesFound > 0 || memoriesCore + memoriesRecalled > 0
    }
    var totalMs: Int?
    var phases: [ActivityPhase]
    var searchesUsed: Int
    var searchesMax: Int?
    var sourcesFound: Int
    var sourcesCited: Int?
    var memoriesCore: Int
    var memoriesRecalled: Int
    var memoryTextsCore: [String]?
    var memoryTextsRecalled: [String]?
    var beats: [ActivityBeat]
    var evidence: [ActivityEvidenceGroup]
    /// Cited from the model's own knowledge: counted with the sources, found by no step.
    var knowledge: [ActivitySourceView] = []
    var developer: [ActivityDeveloperEntry]
    var current: ActivityCurrent?
    /// The live run is paused, waiting for the person's answer.
    var waiting = false
    /// The answer is streaming, so the agent is done thinking (live only).
    var answering = false
    var rounds: ActivityRounds?
}

/// Rounds before the last that tell the model to wrap up, as the retrieval server's llm node
/// does (_WRAP_UP_ROUNDS): with a cap of 8, from round 6.
private let wrapUpRounds = 2

private let searchTools: Set<String> = ["web_search"]
private let askUserTool = "ask_user"
private let knowledgeTools: Set<String> = ["search_knowledge_base"]
/// The step id knowledge sources carry: no step of the log found them.
private let knowledgeStep = "knowledge"
private let subagentTools: Set<String> = ["spawn_agent"]
private let planTools: Set<String> = ["write_todos"]
private let fileTools: Set<String> = ["fs_read", "fs_write", "fs_list"]

func activityToolFamily(_ names: [String]) -> ActivityToolFamily {
    guard !names.isEmpty else { return .other }
    func all(_ set: Set<String>) -> Bool { names.allSatisfy(set.contains) }
    if all(searchTools) { return .search }
    if all(knowledgeTools) { return .knowledge }
    if all(subagentTools) { return .subagent }
    if all(planTools) { return .plan }
    if all(fileTools) { return .files }
    return .other
}

/// "docs.python.org" for https://docs.python.org/3/…; the raw url when unparsable.
func activityDomain(_ url: String) -> String {
    guard let host = URL(string: url)?.host, !host.isEmpty else { return url }
    return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
}

private final class StepRecord {
    let id: String
    let kind: String
    let node: String
    let name: String
    var startAt: Int?
    var firstTokenMs: Int?
    /// The step began writing a tool call (`step.calling`).
    var calling = false
    /// The step wrote more than a preamble's worth of text (`step.writing`).
    var writing = false
    var end: ActivityEvent?
    var liveCalls: [String: ActivityToolCall] = [:]
    /// The For each or Parallel step that ran this one, and in which branch.
    var forEach: String?
    var parallel: String?
    var branch: Int?
    var label: String?

    func place(_ event: ActivityEvent) {
        forEach = forEach ?? event.forEach
        parallel = parallel ?? event.parallel
        branch = branch ?? event.branch
        label = label ?? event.label
    }

    init(id: String, kind: String, node: String, name: String, startAt: Int?) {
        self.id = id
        self.kind = kind
        self.node = node
        self.name = name
        self.startAt = startAt
    }
}

/// - Parameters:
///   - nowMs: milliseconds since the turn started, on the server's clock: now while live, or where
///     the clock stood when the reply stopped being live. A turn that never logged its end ends there.
///   - stopReason: the message's stop reason; "cancelled" means the user stopped it.
///   - citedFallback: cited source indices for logs whose turn.end carries none.
///   - knowledgeSources: sources the answer cites from the model's own knowledge. No step found
///     them, so they come from the message's source list, not the log.
func reduceActivity(
    _ events: [ActivityEvent],
    isLive: Bool,
    nowMs: Int? = nil,
    stopReason: String? = nil,
    citedFallback: [Int]? = nil,
    knowledgeSources: [WebSource]? = nil
) -> ActivityView {
    var steps: [StepRecord] = []
    var byId: [String: StepRecord] = [:]
    var turnEnd: ActivityEvent?
    /// "<For each>#<branch>" → the run's index for each index the branch reported.
    var renumbers: [String: [String: Int]] = [:]
    var lastAt = 0

    func stepFor(_ id: String, _ kind: String, _ node: String, _ name: String, _ at: Int?) -> StepRecord {
        if let existing = byId[id] { return existing }
        let step = StepRecord(id: id, kind: kind, node: node, name: name, startAt: at)
        byId[id] = step
        steps.append(step)
        return step
    }

    for event in events {
        if let at = event.at { lastAt = max(lastAt, at) }
        switch event.type {
        case .stepStart:
            guard let id = event.id else { continue }
            stepFor(id, event.kind ?? "llm", event.node ?? id, event.name ?? id, event.at).place(event)
        case .stepProgress:
            if let id = event.id, let step = byId[id] { step.firstTokenMs = event.firstTokenMs }
        case .stepCalling:
            if let id = event.id, let step = byId[id] { step.calling = true }
        case .stepWriting:
            if let id = event.id, let step = byId[id] { step.writing = true }
        case .stepCall:
            if let id = event.id, let step = byId[id], let call = event.call {
                let key = call.id.flatMap { $0.isEmpty ? nil : $0 } ?? "seq-\(call.seq ?? step.liveCalls.count + 1)"
                step.liveCalls[key] = call
            }
        case .stepEnd:
            guard let id = event.id else { continue }
            let startAt = (event.at != nil && event.durationMs != nil) ? event.at! - event.durationMs! : nil
            let step = stepFor(id, event.kind ?? "llm", event.node ?? id, event.name ?? id, startAt)
            step.end = event
            step.place(event)
            if let first = event.firstTokenMs { step.firstTokenMs = first }
        case .stepSources:
            if let node = event.node, let branch = event.branch { renumbers["\(node)#\(branch)"] = event.renumber ?? [:] }
        case .turnEnd:
            turnEnd = event
        case .turnStart, .stepPrompt, .stepText, .stepBranch, .stepRoute, .stepCoding:
            break
        }
    }

    let status: ActivityTurnStatus
    if let turnEnd { status = turnEnd.turnOutcome == "error" ? .failed : .done }
    else if isLive { status = .live }
    else { status = .stopped }

    let clockMs = max(nowMs ?? lastAt, lastAt)
    let now: Int? = status == .live ? clockMs : nil
    let totalMs: Int?
    if let turnEnd {
        totalMs = turnEnd.durationMs ?? (lastAt > 0 ? lastAt : nil)
    } else {
        totalMs = status == .live || clockMs > 0 ? clockMs : nil
    }

    let openStatus: ActivityStepStatus = status == .live ? .running : (status == .failed ? .failed : .stopped)
    func stepStatus(_ step: StepRecord) -> ActivityStepStatus {
        guard let end = step.end else { return openStatus }
        return end.interrupted ? .stopped : .done
    }
    func stepDuration(_ step: StepRecord) -> Int? {
        if let duration = step.end?.durationMs { return duration }
        guard let start = step.startAt else { return nil }
        let until = status == .live ? now! : (totalMs ?? lastAt)
        return max(0, until - start)
    }

    // Interim source lists hold every result, so citations come from turn.end; only a
    // finished turn's own source list may stand in for older records.
    let citedIndices: Set<Int>? = {
        if let cited = turnEnd?.cited { return Set(cited) }
        if status == .done, let fallback = citedFallback { return Set(fallback) }
        return nil
    }()
    func isCited(_ index: Int) -> Bool? { citedIndices.map { $0.contains(index) } }

    // Pair each tools step with the requests of the llm step that asked for it. Branches run
    // side by side, so each pairs within its own branch.
    var requestsFor: [String: [ActivityToolRequest]] = [:]
    var pending: [String: [ActivityToolRequest]] = [:]
    func branchKey(_ step: StepRecord) -> String { "\(step.forEach ?? step.parallel ?? "")#\(step.branch.map(String.init) ?? "")" }
    for step in steps {
        if step.kind == "llm", step.end?.outcome == "tool_calls" {
            pending[branchKey(step)] = step.end?.toolCalls ?? []
        } else if step.kind == "tools" {
            requestsFor[step.id] = pending[branchKey(step)] ?? []
            pending[branchKey(step)] = nil
        }
    }

    func callStatus(_ call: ActivityToolCall, _ stepStatus: ActivityStepStatus) -> ActivityCallStatus {
        if let error = call.error, !error.isEmpty { return .failed }
        if call.mode == "skip" { return .skipped }
        if call.mode == "exhausted" { return .denied }
        switch stepStatus {
        case .running, .done: return .done
        case .stopped: return .stopped
        case .failed: return .failed
        }
    }

    func callsOf(_ step: StepRecord) -> [ActivityCallView] {
        let st = stepStatus(step)
        let requests = requestsFor[step.id] ?? []
        let renumber = step.forEach.flatMap { renumbers["\($0)#\(step.branch.map(String.init) ?? "")"] }
        func indexOf(_ index: Int) -> Int { renumber?[String(index)] ?? index }
        if let end = step.end {
            return (end.calls ?? []).enumerated().map { offset, call in
                let seq = call.seq ?? offset + 1
                let query = call.arguments.mainArgument
                let purpose = call.arguments.purpose
                    ?? requests.first { $0.id == call.id }?.arguments.purpose
                let trimmedError = call.error?.trimmingCharacters(in: .whitespacesAndNewlines)
                return ActivityCallView(
                    key: (call.id?.isEmpty == false ? call.id! : "seq-\(seq)"),
                    seq: seq,
                    name: call.name,
                    query: query,
                    purpose: purpose,
                    status: callStatus(call, st),
                    mode: call.mode,
                    durationMs: call.durationMs,
                    resultCount: call.resultCount,
                    excerpt: call.resultExcerpt.flatMap { $0.isEmpty ? nil : $0 },
                    error: (trimmedError?.isEmpty == false) ? trimmedError : nil,
                    sources: call.sources.map { source in
                        var source = source
                        source.index = indexOf(source.index)
                        return ActivitySourceView(source: source, domain: activityDomain(source.url),
                                                  cited: isCited(source.index), stepId: step.id,
                                                  callSeq: seq, query: query)
                    },
                    hasDetails: call.hasDetails,
                    declined: call.asked?.declined ?? false
                )
            }
        }
        // Running (or cut off): the requested calls, ticked off as they finish.
        return requests.enumerated().map { offset, request in
            let live = step.liveCalls[request.id] ?? step.liveCalls["seq-\(offset + 1)"]
            let seq = live?.seq ?? offset + 1
            var view = ActivityCallView(
                key: request.id.isEmpty ? "seq-\(seq)" : request.id,
                seq: seq,
                name: request.name,
                query: request.arguments.mainArgument,
                purpose: request.arguments.purpose,
                status: st == .running ? .running : (st == .failed ? .failed : (st == .done ? .done : .stopped)),
                sources: [],
                hasDetails: false
            )
            if let live {
                view.status = callStatus(live, .done)
                view.mode = live.mode
                view.durationMs = live.durationMs
                view.resultCount = live.resultCount
                view.error = live.error
            }
            return view
        }
    }

    let finalAnswer = steps.last { step in
        step.kind == "llm" && step.forEach == nil && (step.end?.outcome == "answer" || step.end?.outcome == "structured")
    }

    // The tool loop shown round by round: one step made every model call.
    let topLlm = steps.filter { $0.kind == "llm" && $0.forEach == nil && $0.parallel == nil }
    let loopNode: String? = {
        guard let first = topLlm.first, topLlm.allSatisfy({ $0.node == first.node }),
              topLlm.contains(where: { step in
                  guard let round = step.end?.round else { return false }
                  return round >= 2 || step.end?.outcome == "tool_calls"
              }) else { return nil }
        return first.node
    }()
    var roundOfStep: [String: Int] = [:]
    var maxRounds: Int?
    if let loopNode {
        var last = 0
        var pendingRound: Int?
        for step in steps where step.forEach == nil && step.parallel == nil {
            if step.kind == "llm", step.node == loopNode {
                last = step.end?.round ?? last + 1
                if let cap = step.end?.maxRounds { maxRounds = cap }
                roundOfStep[step.id] = last
                pendingRound = step.end?.outcome == "tool_calls" ? last : nil
            } else if step.kind == "tools", let round = pendingRound {
                roundOfStep[step.id] = round
                pendingRound = nil
            }
        }
    }

    var beats: [ActivityBeat] = []
    var evidence: [ActivityEvidenceGroup] = []
    var developer: [ActivityDeveloperEntry] = []
    var foundOrder: [Int] = []
    var foundSources: [Int: ActivitySourceView] = [:]
    var memoriesCore = 0
    var memoriesRecalled = 0
    var textsCore: [String]?
    var textsRecalled: [String]?
    var searchesUsed = 0
    var searchMax: Int?
    var toolRounds = 0
    var sawTools = false

    // A step that sent its prompt as step.prompt leaves it out of step.end.
    var promptsById: [String: String] = [:]
    for event in events where event.type == .stepPrompt {
        if let id = event.id, let prompt = event.prompt, !prompt.isEmpty { promptsById[id] = prompt }
    }

    for step in steps {
        let st = stepStatus(step)
        let duration = stepDuration(step)
        let end = step.end
        let prompt = end?.developerPrompt ?? promptsById[step.id]
        if let end, !(prompt ?? "").isEmpty || !(end.developerResponse ?? "").isEmpty {
            developer.append(ActivityDeveloperEntry(stepId: step.id, name: step.name,
                                                    prompt: prompt, response: end.developerResponse))
        }

        if step.forEach != nil, step.kind != "tools" { continue }
        // A coding agent's work shows in the thinking panel's own row, not as a beat.
        if step.kind == "coding" { continue }

        switch step.kind {
        case "memory":
            let core = end?.countsCore ?? 0
            let recalled = end?.countsRecalled ?? 0
            memoriesCore += core
            memoriesRecalled += recalled
            if let end, end.memoriesCore != nil || end.memoriesRecalled != nil {
                textsCore = (textsCore ?? []) + (end.memoriesCore ?? [])
                textsRecalled = (textsRecalled ?? []) + (end.memoriesRecalled ?? [])
            }
            beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration,
                                      kind: .memory(core: core, recalled: recalled,
                                                    textsCore: end?.memoriesCore, textsRecalled: end?.memoriesRecalled)))
        case "input", "approval":
            beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration,
                                      kind: .input(interrupted: end?.interrupted ?? false)))
        case "tools":
            sawTools = true
            let calls = callsOf(step)
            // A round that paused to ask the person (ask_user) ran nothing yet:
            // it reads like a Human check, and the resumed round runs the calls.
            if end?.interrupted == true, calls.isEmpty,
               (requestsFor[step.id] ?? []).contains(where: { $0.name == askUserTool }) {
                beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration,
                                          kind: .input(interrupted: true)))
                continue
            }
            for call in calls {
                // The backend's budget counts every search it dispatched; skipped, denied
                // and declined calls never reached the provider.
                if searchTools.contains(call.name), call.status != .skipped, call.status != .denied, !call.declined {
                    searchesUsed += 1
                }
                for source in call.sources where foundSources[source.source.index] == nil {
                    foundSources[source.source.index] = source
                    foundOrder.append(source.source.index)
                }
            }
            if let max = end?.budgetMax { searchMax = max }
            let sources = calls.flatMap(\.sources)
            let citedCount = citedIndices == nil ? nil : sources.filter { $0.cited == true }.count
            let family = activityToolFamily(calls.map(\.name))
            evidence.append(ActivityEvidenceGroup(
                stepId: step.id, beatId: step.forEach ?? step.id, family: family, status: st, durationMs: duration,
                calls: calls, sources: sources,
                failedCalls: calls.filter { $0.status == .failed || $0.status == .skipped || $0.status == .denied },
                found: sources.count, cited: citedCount))
            if step.forEach != nil { continue }
            beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration,
                                      kind: .tools(family: family, calls: calls, found: sources.count, cited: citedCount,
                                                   budgetUsed: end?.budgetUsed, budgetMax: end?.budgetMax, todos: end?.todos)))
        default:
            guard let end else {
                beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration,
                                          kind: .thinking(writing: step.firstTokenMs != nil, name: step.name)))
                continue
            }
            if end.outcome == "tool_calls" {
                toolRounds += 1
                let requests = end.toolCalls ?? []
                let reasoning = end.reasoning?.trimmingCharacters(in: .whitespacesAndNewlines)
                beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration,
                                          kind: .plan(round: toolRounds,
                                                      reasoning: (reasoning?.isEmpty == false) ? reasoning : nil,
                                                      requests: requests,
                                                      family: activityToolFamily(requests.map(\.name)))))
            } else if step === finalAnswer {
                let first = step.firstTokenMs
                if sawTools, let first, let duration, first < duration {
                    beats.append(ActivityBeat(id: step.id + "#read", status: st, durationMs: first,
                                              kind: .read(sourcesRead: foundSources.count)))
                    beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration - first,
                                              kind: .answer(outcome: end.outcome ?? "answer", citedSources: [])))
                } else {
                    beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration,
                                              kind: .answer(outcome: end.outcome ?? "answer", citedSources: [])))
                }
            } else if end.outcome == "output" {
                let summary = end.summary?.trimmingCharacters(in: .whitespacesAndNewlines)
                beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration,
                                          kind: .output(name: step.name, summary: (summary?.isEmpty == false) ? summary : nil)))
            } else if end.outcome == "answer" || end.outcome == "structured" {
                beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration,
                                          kind: .output(name: step.name, summary: nil)))
            } else {
                beats.append(ActivityBeat(id: step.id, status: st, durationMs: duration, kind: .empty(name: step.name)))
            }
        }
    }

    let knowledge: [ActivitySourceView] = status == .live ? [] : (knowledgeSources ?? []).map {
        ActivitySourceView(source: ActivitySource($0), domain: "", cited: true, stepId: knowledgeStep, callSeq: 0)
    }
    let citedFromSteps: [ActivitySourceView]? = citedIndices.map { indices in
        foundOrder.compactMap { foundSources[$0] }.filter { indices.contains($0.source.index) }
    }
    let citedSources: [ActivitySourceView]? = citedFromSteps == nil && knowledge.isEmpty
        ? nil
        : ((citedFromSteps ?? []) + knowledge).sorted { $0.source.index < $1.source.index }
    if let citedSources {
        beats = beats.map { beat in
            guard case .answer(let outcome, _) = beat.kind else { return beat }
            var copy = beat
            copy.kind = .answer(outcome: outcome, citedSources: citedSources)
            return copy
        }
    }

    var rounds: ActivityRounds?
    if loopNode != nil {
        func roundOf(_ beat: ActivityBeat) -> Int? {
            roundOfStep[beat.id.hasSuffix("#read") ? String(beat.id.dropLast(5)) : beat.id]
        }
        var numbers: [Int] = []
        for beat in beats { if let round = roundOf(beat), !numbers.contains(round) { numbers.append(round) } }
        let used = max(0, numbers.max() ?? 0)
        func queriesOf(_ round: Int) -> [(name: String, query: String)] {
            beats.flatMap { beat -> [(name: String, query: String)] in
                guard roundOf(beat) == round, case .tools(let family, let calls, _, _, _, _, _) = beat.kind,
                      family == .search || family == .knowledge else { return [] }
                return calls.compactMap { call in call.query.map { (call.name, $0) } }
            }
        }
        let firstWrapUp = numbers.first { round in
            guard let maxRounds else { return false }
            return round >= maxRounds - wrapUpRounds && round < maxRounds
        }
        let answerRound = finalAnswer.flatMap { roundOfStep[$0.id] }
        rounds = ActivityRounds(
            used: used,
            max: maxRounds,
            hitCap: maxRounds.map { used >= $0 } ?? false,
            marks: numbers.map { round in
                var tags: [ActivityRoundTag] = []
                let earlier = numbers.filter { $0 < round }.flatMap(queriesOf)
                let before = queriesOf(round - 1)
                if queriesOf(round).contains(where: { q in
                    before.contains { $0.name == q.name } && !earlier.contains { $0.name == q.name && $0.query == q.query }
                }) {
                    tags.append(.betterQuery)
                }
                if round == firstWrapUp { tags.append(.wrapUp) }
                if let maxRounds, round >= maxRounds { tags.append(.lastRound) }
                return ActivityRoundMark(round: round, tags: tags, answer: round == answerRound)
            }
        )
    }

    return ActivityView(
        status: status,
        isEmpty: steps.isEmpty,
        totalMs: totalMs,
        phases: phasesOf(steps, status: status, totalMs: totalMs, stepStatus: stepStatus,
                         stepDuration: stepDuration, finalAnswer: finalAnswer),
        searchesUsed: searchesUsed,
        searchesMax: searchMax,
        sourcesFound: foundSources.count + knowledge.count,
        sourcesCited: citedSources?.count,
        memoriesCore: memoriesCore,
        memoriesRecalled: memoriesRecalled,
        memoryTextsCore: textsCore,
        memoryTextsRecalled: textsRecalled,
        beats: beats,
        evidence: evidence,
        knowledge: knowledge,
        developer: developer,
        current: status == .live ? currentOf(steps, stepStatus: stepStatus, callsOf: callsOf) : nil,
        waiting: status == .live && isWaitingOnPerson(events),
        answering: status == .live && isAnswering(steps, finalAnswer: finalAnswer),
        rounds: rounds
    )
}

/// The newest step is the answer: an llm step past a preamble's worth of text with no tool
/// call (`step.writing`, never `step.calling`), or the answer step that just ended.
private func isAnswering(_ steps: [StepRecord], finalAnswer: StepRecord?) -> Bool {
    guard let latest = steps.last, latest.kind == "llm" else { return false }
    if latest.end != nil { return latest === finalAnswer }
    return latest.writing && !latest.calling
}

private func phasesOf(
    _ steps: [StepRecord],
    status: ActivityTurnStatus,
    totalMs: Int?,
    stepStatus: (StepRecord) -> ActivityStepStatus,
    stepDuration: (StepRecord) -> Int?,
    finalAnswer: StepRecord?
) -> [ActivityPhase] {
    var ms: [ActivityPhaseID: Int] = [:]
    var running: ActivityPhaseID?
    var sawTools = false
    var counted = 0

    for step in steps {
        let duration = stepDuration(step) ?? 0
        let live = stepStatus(step) == .running
        counted += duration
        switch step.kind {
        case "memory":
            ms[.memory, default: 0] += duration
            if live { running = .memory }
        case "tools":
            sawTools = true
            ms[.search, default: 0] += duration
            if live { running = .search }
        case "input", "approval":
            ms[.setup, default: 0] += duration
        case "coding":
            ms[.coding, default: 0] += duration
            if live { running = .coding }
        default:
            let first = step.firstTokenMs
            if step === finalAnswer, let first, first <= duration {
                ms[.reason, default: 0] += first
                ms[.answer, default: 0] += duration - first
            } else if live, let first, first <= duration {
                ms[sawTools ? .reason : .plan, default: 0] += first
                ms[.answer, default: 0] += duration - first
                running = .answer
            } else if step === finalAnswer {
                ms[.answer, default: 0] += duration
            } else if step.end?.outcome == "tool_calls" || (live && !sawTools) {
                ms[sawTools ? .reason : .plan, default: 0] += duration
                if live { running = sawTools ? .reason : .plan }
            } else {
                ms[.reason, default: 0] += duration
                if live { running = .reason }
            }
        }
    }
    if let totalMs, totalMs > counted { ms[.setup, default: 0] += totalMs - counted }
    // Live with no step open: the agent is between steps or not started yet.
    if status == .live, running == nil { running = .setup }
    return ActivityPhaseID.allCases
        .filter { (ms[$0] ?? 0) > 0 || running == $0 }
        .map { ActivityPhase(id: $0, ms: ms[$0] ?? 0, running: running == $0) }
}

/// The run is paused on the person: its last step ended interrupted, and none is open.
func isWaitingOnPerson(_ events: [ActivityEvent]) -> Bool {
    var open = Set<String>()
    var lastInterrupted = false
    for event in events {
        if event.type == .stepStart, let id = event.id {
            open.insert(id)
            lastInterrupted = false
        } else if event.type == .stepEnd {
            if let id = event.id { open.remove(id) }
            lastInterrupted = event.interrupted
        }
    }
    return lastInterrupted && open.isEmpty
}

private func currentOf(
    _ steps: [StepRecord],
    stepStatus: (StepRecord) -> ActivityStepStatus,
    callsOf: (StepRecord) -> [ActivityCallView]
) -> ActivityCurrent? {
    guard let open = steps.last(where: { stepStatus($0) == .running }) else { return nil }
    switch open.kind {
    case "memory": return .memory
    case "input", "approval": return .input
    case "coding": return .tool(name: open.name)
    case "tools":
        let calls = callsOf(open)
        let next = calls.first { $0.status == .running } ?? calls.first
        if let next, searchTools.contains(next.name) { return .search(query: next.query) }
        return .tool(name: next?.name ?? open.name)
    default:
        return open.firstTokenMs != nil ? .writing : .thinking
    }
}
