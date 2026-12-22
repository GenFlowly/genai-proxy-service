import Testing
import Foundation
import UIKit
@testable import AI_Wrapper

/// The activity reducer against the shared golden logs (ActivityFixtures are copies of
/// retrieval-server/tests/fixtures/activity). The expected values match the component
/// library's activity.reduce.test.tsx, so both clients derive the same panel.
private final class FixtureBundle {}

private struct Fixture {
    let events: [ActivityEvent]
    let webSources: [Int]
    let live: Bool
    let stopReason: String?

    init(_ name: String) throws {
        let bundle = Bundle(for: FixtureBundle.self)
        let url = try #require(bundle.url(forResource: name, withExtension: "json")
            ?? bundle.url(forResource: name, withExtension: "json", subdirectory: "ActivityFixtures"))
        let json = try #require(JSONValue.parse(try Data(contentsOf: url)))
        events = json["events"]?.array?.compactMap(ActivityEvent.init(json:)) ?? []
        webSources = json["web_sources"]?.array?.compactMap { $0["index"]?.int } ?? []
        live = json["live"]?.boolean ?? false
        stopReason = json["stop_reason"]?.string
    }

    func reduce(nowMs: Int? = nil) -> ActivityView {
        reduceActivity(events, isLive: live, nowMs: nowMs, stopReason: stopReason, citedFallback: webSources)
    }
}

private func phaseMs(_ view: ActivityView) -> [String: Int] {
    Dictionary(uniqueKeysWithValues: view.phases.map { ($0.id.rawValue, $0.ms) })
}

struct ActivityCompletedTurnTests {
    @Test func totalsMatchTheDesignBoards() throws {
        let view = try Fixture("completed_six_searches").reduce()
        #expect(view.status == .done)
        #expect(view.totalMs == 22000)
        #expect(view.searchesUsed == 6)
        #expect(view.searchesMax == 6)
        #expect(view.sourcesFound == 31)
        #expect(view.sourcesCited == 6)
        #expect(view.memoriesCore == 14)
        #expect(view.memoriesRecalled == 2)
    }

    @Test func theReceiptShowsTimeMemoryAllSourcesAndCited() throws {
        let tiles = ActivityFormat.receiptTiles(try Fixture("completed_six_searches").reduce())
        #expect(tiles.map(\.id) == ["activity-tile-time", "activity-tile-memories", "activity-tile-sources", "activity-tile-cited"])
        #expect(tiles.map(\.label) == ["Time", "Memory recalled", "All sources", "Cited"])
        #expect(tiles.map(\.value) == ["22s", "16", "31", "6"])
        #expect(tiles.map(\.sub) == [nil, "2 recalled · 14 core", nil, nil])
    }

    @Test func timeSplitsIntoFivePhases() throws {
        let view = try Fixture("completed_six_searches").reduce()
        #expect(phaseMs(view) == ["memory": 400, "plan": 3100, "search": 10000, "reason": 6500, "answer": 2000])
        #expect(view.phases.map(\.id) == [.memory, .plan, .search, .reason, .answer])
        #expect(!view.phases.contains { $0.running })
    }

    @Test func storyHasSevenBeats() throws {
        let view = try Fixture("completed_six_searches").reduce()
        #expect(view.beats.map(\.typeName) == ["memory", "plan", "tools", "plan", "tools", "read", "answer"])
        #expect(view.beats.map(\.durationMs) == [400, 3100, 4800, 2900, 5200, 3600, 2000])
        guard case .plan(_, let reasoning, _, _) = view.beats[1].kind else { Issue.record("expected plan"); return }
        #expect(reasoning?.hasPrefix("Those three wedges were inferences") == true)
    }

    @Test func callsCarryPurposeCountAndTime() throws {
        let view = try Fixture("completed_six_searches").reduce()
        guard case .tools(let family, let calls, let found, let cited, _, _, _) = view.beats[2].kind else {
            Issue.record("expected tools"); return
        }
        #expect(family == .search)
        #expect(calls.map(\.seq) == [1, 2, 3])
        #expect(calls.map(\.status) == [.done, .done, .done])
        #expect(calls.map(\.resultCount) == [9, 8, 8])
        #expect(calls.map(\.durationMs) == [4600, 3900, 4200])
        #expect(calls[0].purpose == "Find measured technology adoption by industry for small firms.")
        #expect(calls[0].query == "US small business technology adoption by industry, Census ABS 2024-2025")
        #expect(found == 25)
        #expect(cited == 4)
        guard case .tools(_, let secondRound, _, _, _, _, _) = view.beats[4].kind else { Issue.record("expected tools"); return }
        #expect(secondRound[2].resultCount == 0)
    }

    @Test func sourcesKeepSiteIconAndDateAndCitation() throws {
        let view = try Fixture("completed_six_searches").reduce()
        let first = view.evidence[0].sources[0]
        #expect(first.source.index == 1)
        #expect(first.domain == "cms.gov")
        #expect(first.cited == true)
        #expect(first.source.favicon == "https://www.cms.gov/favicon.ico")
        #expect(first.source.publishedDate == "2023-06-01")
        #expect(view.evidence[0].sources[1].cited == false)
        #expect(view.evidence.map(\.found) == [25, 6])
        #expect(view.evidence.map(\.cited) == [4, 2])
    }

    @Test func answerListsTheSourcesItCites() throws {
        let view = try Fixture("completed_six_searches").reduce()
        guard case .answer(_, let cited) = view.beats[6].kind else { Issue.record("expected answer"); return }
        #expect(cited.map(\.source.index) == [1, 3, 12, 21, 26, 27])
    }

    @Test func authorDataIsKeptForTheAuthor() throws {
        let view = try Fixture("completed_six_searches").reduce()
        #expect(view.memoryTextsRecalled?.count == 2)
        #expect(view.memoryTextsCore?.count == 14)
        #expect(view.developer.count == 3)
    }
}

/// activity.reduce.test.tsx "when the answer starts": the panel folds on this.
struct ActivityAnswerStartTests {
    /// The completed turn's log up to and including the first matching event.
    private func upTo(_ type: ActivityEventType, _ id: String) throws -> [ActivityEvent] {
        let events = try Fixture("completed_six_searches").events
        let index = try #require(events.firstIndex { $0.type == type && $0.id == id })
        return Array(events.prefix(through: index))
    }

    private func answering(_ events: [ActivityEvent]) -> Bool {
        reduceActivity(events, isLive: true).answering
    }

    @Test func takesTheStepForTheAnswerOnceItWritesMoreThanAPreamble() throws {
        #expect(!answering(try upTo(.stepProgress, "NODAGENT001:3")))
        #expect(answering(try upTo(.stepWriting, "NODAGENT001:3")))
    }

    @Test func neverTakesAPreambleFollowedByAToolCallForTheAnswer() throws {
        #expect(!answering(try upTo(.stepProgress, "NODAGENT001:1")))
        #expect(!answering(try upTo(.stepCalling, "NODAGENT001:1")))
        let json = try #require(JSONValue.parse(Data(#"{"v":2,"at":21500,"type":"step.calling","id":"NODAGENT001:3"}"#.utf8)))
        let calling = try #require(ActivityEvent(json: json))
        #expect(!answering(try upTo(.stepWriting, "NODAGENT001:3") + [calling]))
    }

    @Test func isTheAnswerOnceTheAnswerStepEnds() throws {
        #expect(answering(try upTo(.stepEnd, "NODAGENT001:3")))
    }

    @Test func isThinkingWhileALaterStepRunsAndNeverOnceTheLogSaysTheTurnIsOver() throws {
        #expect(!(try Fixture("live_mid_turn").reduce(nowMs: 14300).answering))
        let ended = reduceActivity(try Fixture("completed_six_searches").events, isLive: true)
        #expect(ended.status == .done)
        #expect(!ended.answering)
    }
}

struct ActivityLiveTurnTests {
    @Test func clockRunsOnTheServerTimeline() throws {
        let view = try Fixture("live_mid_turn").reduce(nowMs: 14300)
        #expect(view.status == .live)
        #expect(view.totalMs == 14300)
        #expect(phaseMs(view) == ["memory": 400, "plan": 3100, "search": 7900, "reason": 2900])
        #expect(view.phases.first { $0.running }?.id == .search)
    }

    @Test func citedWaitsForTheAnswer() throws {
        let view = try Fixture("live_mid_turn").reduce(nowMs: 14300)
        let cited = try #require(ActivityFormat.receiptTiles(view).last)
        #expect(cited.id == "activity-tile-cited")
        #expect(cited.value == "–")
        #expect(cited.sub == "when answered")
        #expect(ActivityFormat.receiptTiles(view)[2].value == "\(view.sourcesFound)")
    }

    @Test func runningRoundTicksOffOneQuery() throws {
        let view = try Fixture("live_mid_turn").reduce(nowMs: 14300)
        guard case .tools(_, let calls, _, _, _, _, _) = view.beats.last!.kind else { Issue.record("expected tools"); return }
        #expect(view.beats.last?.status == .running)
        #expect(calls.map(\.status) == [.done, .running, .running])
        #expect(calls.map(\.resultCount) == [4, nil, nil])
        #expect(calls[1].purpose == "Measure how much eligible CCM billing goes unused.")
        #expect(view.current == .search(query: "unused CCM billing eligible practices percent"))
    }

    @Test func citationsWaitForTheAnswer() throws {
        let fixture = try Fixture("live_mid_turn")
        let view = fixture.reduce(nowMs: 14300)
        #expect(view.searchesUsed == 6)
        #expect(view.searchesMax == 6)
        #expect(view.sourcesFound == 25)
        #expect(view.sourcesCited == nil)
        let withFallback = reduceActivity(fixture.events, isLive: true, nowMs: 14300, citedFallback: [1, 2, 3])
        #expect(withFallback.sourcesCited == nil)
    }
}

struct ActivityEdgeCaseTests {
    @Test func budgetModesCountOnlyDispatchedSearches() throws {
        let view = try Fixture("denied_searches").reduce()
        #expect(view.searchesUsed == 5)
        #expect(view.searchesMax == 5)
        #expect(view.sourcesFound == 6)
        #expect(view.sourcesCited == 2)
        #expect(view.evidence.map { $0.calls.map(\.status) } == [
            [.done, .done, .done, .skipped],
            [.done, .skipped, .skipped],
            [.done, .denied],
        ])
        #expect(view.evidence.reduce(0) { $0 + $1.failedCalls.count } == 4)
        let rounds = view.beats.compactMap { beat -> Int? in
            if case .plan(let round, _, _, _) = beat.kind { return round }
            return nil
        }
        #expect(rounds == [1, 2, 3])
    }

    @Test func anErroredTurnFailsItsOpenStep() throws {
        let view = try Fixture("error_turn").reduce()
        #expect(view.status == .failed)
        #expect(view.totalMs == 4200)
        #expect(view.beats.last?.typeName == "thinking")
        #expect(view.beats.last?.status == .failed)
        #expect(view.beats.last?.durationMs == 700)
        guard case .tools(_, let calls, _, _, _, _, _) = view.beats[2].kind else { Issue.record("expected tools"); return }
        #expect(calls[1].status == .failed)
        #expect(calls[1].error == "TimeoutError: search provider did not answer within 30s")
        #expect(view.sourcesCited == nil)
    }

    @Test func aSubagentIsItsOwnFamily() throws {
        let view = try Fixture("subagent_call").reduce()
        #expect(view.beats.map(\.typeName) == ["memory", "plan", "tools", "read", "answer"])
        guard case .tools(let family, let calls, _, _, _, _, _) = view.beats[2].kind else { Issue.record("expected tools"); return }
        #expect(family == .subagent)
        #expect(calls[0].hasDetails)
        #expect(calls[0].resultCount == 2)
        #expect(calls[0].query?.hasPrefix("Compare ChartSpan and ThoroughCare") == true)
        #expect(view.sourcesFound == 2)
        #expect(view.sourcesCited == 2)
    }

    @Test func aPlainAnswerHasTwoBeats() throws {
        let view = try Fixture("memory_only").reduce()
        #expect(view.beats.map(\.typeName) == ["memory", "answer"])
        #expect(view.beats[1].durationMs == 1900)
        #expect(phaseMs(view) == ["memory": 200, "reason": 600, "answer": 1300])
    }

    @Test func aStoppedTurnKeepsTheCallsThatFinished() throws {
        let view = try Fixture("stopped_turn").reduce()
        #expect(view.status == .stopped)
        #expect(view.totalMs == 7900)
        guard case .tools(_, let calls, _, _, _, _, _) = view.beats.last!.kind else { Issue.record("expected tools"); return }
        #expect(view.beats.last?.status == .stopped)
        #expect(calls.map(\.status) == [.stopped, .done, .done])
        #expect(view.current == nil)
    }

    @Test func setupFillsTheWaitBeforeTheFirstStep() {
        let start = ActivityEvent(json: JSONValue.parse(#"{"v":2,"at":0,"type":"turn.start"}"#)!)!
        let view = reduceActivity([start], isLive: true, nowMs: 2400)
        #expect(view.phases == [ActivityPhase(id: .setup, ms: 2400, running: true)])
    }

    @Test func convertedHistoryWithNothingToReportHasNoReceipt() {
        let events = [
            #"{"v":2,"at":null,"type":"turn.start"}"#,
            #"{"v":2,"at":null,"type":"step.start","id":"a:1","kind":"llm","node":"a","name":"Agent"}"#,
            #"{"v":2,"at":null,"type":"step.end","id":"a:1","kind":"llm","node":"a","name":"Agent","outcome":"answer"}"#,
            #"{"v":2,"at":null,"type":"turn.end","outcome":"completed"}"#,
        ].compactMap { JSONValue.parse($0).flatMap(ActivityEvent.init(json:)) }
        #expect(events.count == 4)
        #expect(reduceActivity(events, isLive: false).hasReceipt == false)
        for name in ["completed_six_searches", "live_mid_turn", "memory_only", "stopped_turn"] {
            #expect((try? Fixture(name).reduce().hasReceipt) == true)
        }
    }

    @Test func otherVersionsAndTypesAreNotEvents() {
        #expect(ActivityEvent(json: JSONValue.parse(#"{"v":1,"type":"turn.start"}"#)!) == nil)
        #expect(ActivityEvent(json: JSONValue.parse(#"{"v":2,"at":1,"type":"step.future"}"#)!) == nil)
    }

    @Test func durationsAndDatesFormatLikeTheWeb() {
        #expect(ActivityFormat.duration(400) == "0.4s")
        #expect(ActivityFormat.duration(4800) == "4.8s")
        #expect(ActivityFormat.duration(22000) == "22s")
        #expect(ActivityFormat.duration(65000) == "1m 05s")
        #expect(ActivityFormat.sourceDate("Sun, 25 Oct 2026 00:00:00 GMT") != nil)
        #expect(ActivityFormat.sourceDate("2023-06-01") != nil)
        #expect(ActivityFormat.sourceDate("not a date") == nil)
        #expect(ActivityFormat.usableFavicon("http://a.test/favicon.ico") == nil)
        #expect(ActivityFormat.monogram("cms.gov") == "C")
    }
}

/// Citations from the model's own knowledge: the message's source list carries them, no step
/// found them, and they count with the cited sources like the library's reducer counts them.
struct ActivityKnowledgeSourceTests {
    private let knowledge = [WebSource(index: 1, title: "Madrian & Shea, QJE, 2001", url: "", origin: "training")]

    @Test func theyCountAsCitedAndJoinTheAnswer() throws {
        let fixture = try Fixture("memory_only")
        let view = reduceActivity(fixture.events, isLive: false, knowledgeSources: knowledge)
        #expect(view.sourcesFound == 1)
        #expect(view.sourcesCited == 1)
        #expect(view.knowledge.map(\.source.index) == [1])
        #expect(view.knowledge.first?.cited == true)
        let answer = view.beats.compactMap { beat -> [ActivitySourceView]? in
            if case .answer(_, let cited) = beat.kind { return cited }
            return nil
        }.first
        #expect(answer?.map(\.source.index) == [1])
    }

    @Test func theAnswerStepShowsTheReferenceNotJustItsNumber() throws {
        let fixture = try Fixture("memory_only")
        let sources = knowledge + [WebSource(index: 2, title: " ", url: "", origin: "training")]
        let view = reduceActivity(fixture.events, isLive: false, knowledgeSources: sources)
        let answer = view.beats.compactMap { beat -> [ActivitySourceView]? in
            if case .answer(_, let cited) = beat.kind { return cited }
            return nil
        }.first
        // A reference that came back empty still says where the citation is from.
        #expect(answer?.map(\.answerChipLabel) == ["[1] Madrian & Shea, QJE, 2001", "[2] From training knowledge"])
    }

    @Test func aLiveTurnAddsNone() throws {
        let fixture = try Fixture("live_mid_turn")
        let view = reduceActivity(fixture.events, isLive: true, knowledgeSources: knowledge)
        #expect(view.knowledge.isEmpty)
    }
}

struct ActivityAskUserTests {
    private func events(_ lines: [String]) throws -> [ActivityEvent] {
        try lines.map { line in
            let json = try #require(JSONValue.parse(Data(line.utf8)))
            return try #require(ActivityEvent(json: json))
        }
    }

    @Test func aRoundThatAsksThePersonWaitsLikeAHumanCheck() throws {
        let log = try events([
            #"{"v":2,"at":0,"type":"turn.start"}"#,
            #"{"v":2,"at":0,"type":"step.start","id":"A:1","kind":"llm","node":"A","name":"Agent"}"#,
            #"{"v":2,"at":2300,"type":"step.end","id":"A:1","kind":"llm","node":"A","name":"Agent","duration_ms":2300,"outcome":"tool_calls","tool_calls":[{"id":"q1","name":"ask_user","args":{"question":"Which city?"}}]}"#,
            #"{"v":2,"at":2300,"type":"step.start","id":"T:1","kind":"tools","node":"T","name":"Tools"}"#,
            #"{"v":2,"at":2500,"type":"step.end","id":"T:1","kind":"tools","node":"T","name":"Tools","duration_ms":200,"interrupted":true,"calls":[]}"#,
        ])
        let view = reduceActivity(log, isLive: true, nowMs: 3000)
        #expect(view.beats.map(\.typeName) == ["plan", "input"])
        #expect(ActivityFormat.beatTitle(view.beats[0]) == "Decided to use the ask-the-person tool")
        #expect(ActivityFormat.toolLabel("ask_user") == "the ask-the-person tool")
    }
}

/// thinking.test.tsx: the thinking panel's step rows and status bar from real runs
/// (ActivityFixtures' claim_comparison, ask_delegate, ask_research, ask_cited, loop_agent are
/// copies of the component library's fixtures/thinking).
private func thinking(_ name: String, live: Bool = false) throws -> (run: ThinkingRun, view: ActivityView) {
    let fixture = try Fixture(name)
    let view = reduceActivity(fixture.events, isLive: live)
    return (thinkingRun(fixture.events, view: view, isLive: live), view)
}

private func row(_ run: ThinkingRun, _ name: String) throws -> ThinkingRow {
    try #require(run.rows.first { $0.name == name })
}

private func collapsed(_ row: ThinkingRow) -> String {
    "\(ActivityFormat.rowTitle(row)) · \(ActivityFormat.rowSummary(row, nil))"
}

struct ThinkingRunTests {
    @Test func oneRowPerStepTheAgentRanPerItemNeverAFlowStep() throws {
        let rows = try thinking("claim_comparison").run.rows
        #expect(rows.map(\.name) == ["Response + claims", "Response + claims", "Extract claims", "Align", "Report", "Reviewer", "Revise"])
        #expect(rows.map(\.itemLabel) == ["OpenAI · gpt-5.4-nano", "xAI · grok-4.3", nil, nil, nil, nil, nil])
    }

    @Test func aToolLoopIsOneRowItsCallsInTheRoundThatAskedForThem() throws {
        let align = try row(try thinking("claim_comparison").run, "Align")
        #expect(align.rounds.map(\.outcome) == ["tool_calls", "output"])
        #expect(align.rounds[0].calls.map(\.view.name) == ["similarity"])
        #expect(align.rounds[0].calls.map(\.lane) == [.similarity])
        #expect(align.rounds[1].calls.isEmpty)
    }

    @Test func readingAnEarlierTurnHasItsOwnLaneAndEveryLaneAName() {
        #expect(laneOfTool("read_conversation_turn") == .turns)
        #expect(ActivityFormat.toolLabel("read_conversation_turn") == "the earlier-turn reader")
        for lane in ThinkingLane.allCases {
            #expect(ActivityFormat.laneLabel(lane) != "conversation.activity.lane.\(lane.rawValue)")
        }
    }

    @Test func aRouteStepFoldsIntoTheStepBeforeIt() throws {
        let reviewer = try row(try thinking("claim_comparison").run, "Reviewer")
        #expect(reviewer.route == ActivityRoute(key: nil, value: "unsafe", to: "Revise"))
    }

    @Test func eachStepKnowsWhoReadWhatItWroteFromTheirPromptsSources() throws {
        let run = try thinking("claim_comparison").run
        #expect(try row(run, "Extract claims").readers.map(\.name) == ["Align"])
        #expect(try row(run, "Report").readers.map(\.name) == ["Reviewer", "Revise"])
        #expect(try row(run, "Revise").readers.isEmpty)
        #expect(try row(run, "Extract claims").rounds[0].prompt?.inputs == [
            ActivityPromptInput(key: "original_query", from: "question"),
            ActivityPromptInput(key: "responses_blind", from: "step", node: "NODE23237AB5904", name: "Response + claims"),
        ])
    }

    @Test func stepsThatRanAtOnceAreOneSegmentAndTheLegendReadsInOrder() throws {
        let timeline = try #require(try thinking("claim_comparison").run.timeline)
        #expect(timeline.segments.map(\.lane) == [.reasoning, .reasoning, .reasoning, .similarity,
                                                  .reasoning, .reasoning, .reasoning, .reasoning])
        #expect([timeline.segments[0].startMs, timeline.segments[0].endMs] == [2304, 15640])
        #expect(timeline.legend.map(\.lane) == [.reasoning, .similarity])
        #expect(timeline.legend.reduce(0) { $0 + $1.ms } <= timeline.totalMs)
    }

    @Test func theDelegateRunReadsMemoryThenReasoningBetweenEachTool() throws {
        let timeline = try #require(try thinking("ask_delegate").run.timeline)
        #expect(timeline.segments.map(\.lane) == [.memory, .reasoning, .todos, .reasoning, .subagent, .reasoning,
                                                  .files, .reasoning, .documents, .reasoning, .todos, .reasoning])
        #expect(timeline.legend.map(\.lane) == [.memory, .reasoning, .todos, .subagent, .files, .documents])
        #expect(timeline.legend.map { ActivityFormat.laneLabel($0.lane) } == ["Memory", "Reasoning", "To-dos", "Subagent", "Files", "Documents"])
    }

    @Test func aToolWithoutALaneIsOtherEveryKnownToolHasOne() {
        #expect(laneOfTool("my_crm_lookup") == .other)
        #expect(laneOfTool("web_search") == .search)
        #expect(laneOfTool("spawn_agent") == .subagent)
        #expect(laneOfTool("generate_pdf") == .documents)
    }

    @Test func aLiveRunListsThePlannedStepsStillToCome() throws {
        let events = [
            #"{"v":2,"at":0,"type":"turn.start","steps":[{"node":"A","name":"Research","kind":"llm"},{"node":"B","name":"Outline","kind":"llm"}]}"#,
            #"{"v":2,"at":10,"type":"step.start","id":"A:1","kind":"llm","node":"A","name":"Research"}"#,
        ].compactMap { JSONValue.parse($0).flatMap(ActivityEvent.init(json:)) }
        #expect(events.count == 2)
        let view = reduceActivity(events, isLive: true)
        #expect(thinkingRun(events, view: view, isLive: true).pending.map(\.name) == ["Outline"])
        #expect(thinkingRun(events, view: view, isLive: false).pending.isEmpty)
    }

    @Test func aFinishedReplyIsAFinishedRunEvenWithoutATurnEnd() throws {
        let events = try Fixture("claim_comparison").events.filter { $0.type != .turnEnd }
        let view = reduceActivity(events, isLive: false)
        let rows = thinkingRun(events, view: view, isLive: false).rows
        #expect(rows.allSatisfy { $0.status == .done })
        #expect(thinkingRun(events, view: view, isLive: true).rows.last?.status == .done)
    }
}

/// The thinking panel on real runs (thinking.test.tsx "the thinking panel on real runs"): the
/// wording each row, card and section shows.
struct ThinkingPanelWordingTests {
    @Test func collapsedEachStepWithItsSummaryTheRouteInTheSummary() throws {
        let rows = try thinking("claim_comparison").run.rows
        let lines = rows.map(collapsed)
        #expect(lines[0].hasPrefix("Response + claims · OpenAI · gpt-5.4-nano"))
        #expect(lines[1].hasPrefix("Response + claims · xAI · grok-4.3"))
        #expect(lines[2] == "Extract claims · 7 atomic claims")
        #expect(lines[3] == "Align · 2 of 12 rounds · similarity")
        #expect(lines[4] == "Report · wrote the response")
        #expect(lines[5] == "Reviewer · verdict = unsafe → Revise")
        #expect(lines[6] == "Revise · wrote the response")
    }

    @Test func theHeaderCountsStepsAndToolCalls() throws {
        let (run, view) = try thinking("claim_comparison")
        let header = ActivityFormat.header(view)
        #expect(header.title == "Thought for 46s")
        #expect(ActivityFormat.stepsSummary(view, run: run, parts: header.summary) == ["7 steps", "1 tool call"])
    }

    @Test func thePromptNamesItsSourcesAndTheResponseWhereItWent() throws {
        let run = try thinking("claim_comparison").run
        let extract = try row(run, "Extract claims")
        #expect(extract.rounds[0].prompt?.inputs.map(ActivityFormat.inputChip) == ["your question", "from Response + claims"])
        #expect(extract.readers.map { L("conversation.activity.steps.chipTo", ["name": $0.name]) } == ["→ to Align"])
        let value = try #require(responseFields(ActivityFormat.responseText(extract, nil)))
        let keys = StepFieldsView.keys(value, extract.fields ?? [])
        #expect(keys == ["atomic_claims"])
        #expect(extract.fields?.first?.label == "Atomic claims")
        #expect(value.first?.1.array?.count == 7)
        #expect(L("conversation.activity.steps.showMore", ["count": 7 - 3]) == "Show 4 more")
    }

    @Test func aChoiceFieldKnowsItsChoices() throws {
        let reviewer = try row(try thinking("claim_comparison").run, "Reviewer")
        let verdict = try #require(reviewer.fields?.first { $0.key == "verdict" })
        #expect(verdict.type == "choice")
        #expect(verdict.choices == ["approved", "fixable", "unsafe"])
        let value = try #require(responseFields(ActivityFormat.responseText(reviewer, nil)))
        #expect(value.first { $0.0 == "verdict" }.map { ActivityFormat.plain($0.1) } == "unsafe")
    }

    @Test func aLoopStepShowsItsRoundsTheCallInsideThenTheResponse() throws {
        let align = try row(try thinking("claim_comparison").run, "Align")
        #expect(align.rounds.map { L("conversation.activity.round.label", ["round": $0.round ?? 0, "max": $0.maxRounds ?? 0]) }
                == ["Round 1 of 12", "Round 2 of 12"])
        #expect(ActivityFormat.roundWhat(align.rounds[0]) == "asked for similarity")
        let card = align.rounds[0].calls[0]
        let texts = card.raw?.args?["texts"]?.array ?? []
        #expect(L("conversation.activity.card.texts", ["count": texts.count]) == "7 texts")
        #expect(align.fields?.first?.label == "Agreement matrix")
    }

    @Test func toDosASubagentWithItsOwnPromptAndResponseFilesAndADocument() throws {
        let agent = try row(try thinking("ask_delegate").run, "Agent")
        let calls = agent.rounds.flatMap(\.calls)
        #expect(calls.map(\.view.name) == ["write_todos", "spawn_agent", "fs_write", "generate_pdf", "write_todos"])
        #expect(ToolCardFormat.resultLine(calls[0]) == "0 of 4 done")
        #expect(ToolCardFormat.resultLine(calls[4]) == "3 of 4 done")
        let subagent = calls[1]
        let prompt = ToolCardFormat.str(subagent.raw?.args?["prompt"])
        #expect(prompt?.contains("Write EXACTLY two sentences") == true)
        let report = ToolCardFormat.report(subagent.view.excerpt ?? subagent.raw?.resultExcerpt)
        #expect(report?.contains("Sunlight looks white") == true)
        #expect(report?.contains("Report from the 'general' subagent") == false)
        #expect(ToolCardFormat.str(calls[2].raw?.args?["path"])?.contains("summary.md") == true)
        let pdf = calls[3].raw?.artifacts.compactMap { ToolCardFormat.str($0["filename"]) } ?? []
        #expect(pdf == ["why-the-sky-is-blue.pdf"])
        #expect(L("conversation.activity.card.attached") == "Attached to this reply")
    }

    @Test func searchesTheQueryItsSourcesASkippedOneSaysWhy() throws {
        let agent = try row(try thinking("ask_research").run, "Agent")
        let calls = agent.rounds.flatMap(\.calls)
        let searches = calls.filter { $0.view.name == "web_search" }
        #expect(searches.count == 4)
        #expect(searches[0].view.query?.contains("JWST TRAPPIST-1e detection") == true)
        #expect(searches[3].view.status == .skipped)
        #expect(ToolCardFormat.resultLine(searches[3]).hasPrefix("Skipped"))
        let files = calls.filter { $0.view.name == "fs_write" }
        #expect(ToolCardFormat.str(files.first?.raw?.args?["path"])?.contains("notes.md") == true)
    }

    @Test func aCitedAnswerTheChipTheCitedSourceInItsSearchTheEvidenceCounts() throws {
        let (run, view) = try thinking("ask_cited")
        #expect(L("conversation.activity.steps.cites", ["cited": view.sourcesCited ?? 0, "count": view.sourcesFound])
                == "cites 1 of 5 sources")
        let sources = run.rows[1].rounds.flatMap(\.calls).flatMap(\.view.sources)
        #expect(sources.filter { $0.cited == true }.map(\.source.index) == [3])
        #expect(L("conversation.activity.evidence.citedBadge", ["index": 3]) == "cited [3]")
        let all = view.evidence.flatMap(\.sources) + view.knowledge
        #expect(L("conversation.activity.evidence.all", ["count": all.count]) == "All · 5")
        #expect(all.filter { $0.cited == true }.count == 1)
        #expect(all.filter { $0.cited == false }.count == 4)
    }

    @Test func aLoopAgentFiveStepsItsVerdictChoiceMarked() throws {
        let rows = try thinking("loop_agent").run.rows
        let lines = rows.map(collapsed)
        #expect(lines.count == 5)
        #expect(lines[0].hasPrefix("Research"))
        #expect(lines[1].hasPrefix("Outline"))
        #expect(lines[2].hasPrefix("Writer · pass 1 of 3"))
        #expect(lines[3].hasPrefix("Critique · pass 1 of 3 · verdict = approved"))
        #expect(lines[4].hasPrefix("Final check"))
    }

    @Test func theMemoryRowSaysWhatItKnowsAndARedactedOneHasNoTexts() throws {
        let memory = try #require(try thinking("ask_delegate").run.rows.first)
        #expect(memory.kind == "memory")
        #expect(ActivityFormat.rowSummary(memory, nil).hasSuffix("none recalled for this"))
        let events = try Fixture("completed_six_searches").events
        let full = thinkingRun(events, view: reduceActivity(events, isLive: false), isLive: false).rows[0]
        #expect(ActivityFormat.rowSummary(full, nil) == "14 things it knows about you · 2 recalled for this")
        #expect(full.memoryTexts?.core.count == 14)
    }

    @Test func theWholeTextsWinOverTheExcerpts() throws {
        let extract = try row(try thinking("claim_comparison").run, "Extract claims")
        let whole = String(repeating: "The full prompt. ", count: 600) + "needle needle"
        let texts: StepTextsById = [extract.rounds[0].stepId: StepTexts(system: "You split answers into claims.", prompt: whole)]
        #expect(ActivityFormat.promptText(extract, texts) == whole)
        let hits = whole.components(separatedBy: "\n").reduce(0) { $0 + StepReaderSheet.matches(of: "NEEDLE", in: $1).count }
        #expect(hits == 2)
    }
}

/// Running, failed and stopped steps.
struct ThinkingStateTests {
    private func events(_ lines: [String]) -> [ActivityEvent] {
        lines.compactMap { JSONValue.parse($0).flatMap(ActivityEvent.init(json:)) }
    }

    private let writing = [
        #"{"v":2,"at":0,"type":"turn.start"}"#,
        #"{"v":2,"at":100,"type":"step.start","id":"A:1","kind":"llm","node":"A","name":"Draft","node_type":"GENERATION"}"#,
        #"{"v":2,"at":100,"type":"step.prompt","id":"A:1","prompt":"Write a haiku","chars":13,"inputs":[{"key":"original_query","from":"question"}],"history":2}"#,
        #"{"v":2,"at":900,"type":"step.text","id":"A:1","text":"Old pond, a frog","chars":15}"#,
    ]

    @Test func aRunningStepShowsItsPromptAtOnceAndItsResponseAsItIsWritten() {
        let log = events(writing)
        let view = reduceActivity(log, isLive: true, nowMs: 1200)
        let row = thinkingRun(log, view: view, isLive: true, nowMs: 1200).rows[0]
        #expect(row.status == .running)
        #expect(row.durationMs == 1100)
        #expect(row.rounds[0].prompt?.text == "Write a haiku")
        #expect(row.rounds[0].prompt?.history == 2)
        #expect(ActivityFormat.responseText(row, nil) == "Old pond, a frog")
        #expect(ActivityFormat.rowSummary(row, nil) == "writing…")
        #expect(AppTheme.nodeColor(kind: row.kind, nodeType: row.nodeType) == AppTheme.accentViolet)
    }

    @Test func aStoppedStepKeepsWhatItWroteBeforeStop() {
        let log = events(writing)
        let view = reduceActivity(log, isLive: false, stopReason: "cancelled")
        let row = thinkingRun(log, view: view, isLive: false, stopReason: "cancelled").rows[0]
        #expect(row.status == .stopped)
        #expect(ActivityFormat.rowSummary(row, nil) == "stopped while writing")
        #expect(ActivityFormat.responseText(row, nil) == "Old pond, a frog")
    }

    @Test func aFailedStepShowsItsErrorAndKeepsItsPrompt() {
        let log = events(writing + [
            #"{"v":2,"at":1500,"type":"step.end","id":"A:1","kind":"llm","node":"A","name":"Draft","duration_ms":1400,"error":"The model timed out"}"#,
            #"{"v":2,"at":1600,"type":"turn.end","outcome":"error","duration_ms":1600}"#,
        ])
        let view = reduceActivity(log, isLive: false)
        let run = thinkingRun(log, view: view, isLive: false)
        let row = run.rows[0]
        #expect(row.status == .failed)
        #expect(row.last.error == "The model timed out")
        #expect(row.rounds[0].prompt?.text == "Write a haiku")
        #expect(ActivityFormat.rowSummary(row, nil) == "failed")
        #expect(run.timeline?.segments.map(\.lane) == [.failed])
    }

    @Test func aFailedCallIsRedOnTheStatusBarAndSaysWhy() throws {
        let events = try Fixture("error_turn").events
        let view = reduceActivity(events, isLive: false)
        let run = thinkingRun(events, view: view, isLive: false)
        let failed = run.rows.flatMap { $0.rounds.flatMap(\.calls) }.filter { $0.view.status == .failed }
        #expect(failed.count == 1)
        #expect(failed[0].lane == .failed)
        #expect(failed[0].view.error == "TimeoutError: search provider did not answer within 30s")
        #expect(run.timeline?.segments.contains { $0.lane == .failed } == true)
    }

    @Test func aStoppedTurnStopsTheStepWhoseCallsWereRunning() throws {
        let fixture = try Fixture("stopped_turn")
        let view = fixture.reduce()
        let run = thinkingRun(fixture.events, view: view, isLive: false, stopReason: fixture.stopReason)
        let last = try #require(run.rows.last)
        #expect(last.status == .stopped)
        #expect(last.rounds.flatMap(\.calls).map(\.view.status) == [.stopped, .done, .done])
    }

    @Test func theDeveloperListFallsBackToTheStepsPrompt() throws {
        let view = try Fixture("claim_comparison").reduce()
        let extract = try #require(view.developer.first { $0.name == "Extract claims" })
        #expect(extract.prompt?.hasPrefix("Question: Why did John Wilkes Booth") == true)
    }

    @Test func theFiveNewLaneColorsHaveLightAndDarkValues() {
        let light = UITraitCollection(userInterfaceStyle: .light)
        let dark = UITraitCollection(userInterfaceStyle: .dark)
        func hex(_ color: UIColor, _ traits: UITraitCollection) -> String {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            color.resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
            return String(format: "#%02x%02x%02x", Int((r * 255).rounded()), Int((g * 255).rounded()), Int((b * 255).rounded()))
        }
        let tokens: [(UIColor, String, String)] = [
            (AppTheme.UI.accentRose, "#c2185b", "#ff6b9d"),
            (AppTheme.UI.accentIndigo, "#3f51b5", "#7b8cff"),
            (AppTheme.UI.accentOrange, "#d9480f", "#ff8a3d"),
            (AppTheme.UI.accentLime, "#5c8d1b", "#a3d65c"),
            (AppTheme.UI.accentCyan, "#0e7c86", "#3ec9d6"),
        ]
        for (color, lightHex, darkHex) in tokens {
            #expect(hex(color, light) == lightHex)
            #expect(hex(color, dark) == darkHex)
        }
    }
}

/// Every thinking-panel string the library's en.json has, Localizable.strings has too.
struct ThinkingStringsTests {
    @Test func everyStepsCardLaneAndReaderKeyIsLocalized() throws {
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let strings = try String(contentsOf: repo.appendingPathComponent("IOS App/AI Wrapper/en.lproj/Localizable.strings"), encoding: .utf8)
        for key in ["steps.count_one", "steps.toolCalls_other", "steps.chipTo", "steps.samePrompt", "steps.cites",
                    "card.todosDone", "card.itsPrompt", "card.score", "lane.reasoning", "lane.barLabel",
                    "reader.stepOf", "reader.hits", "reader.copyAll", "round.betterQuery", "tile.steps",
                    "tile.memoryRecalled", "tile.allSources", "tile.cited", "tile.citedPending"] {
            #expect(strings.contains("\"conversation.activity.\(key)\" = "), "missing conversation.activity.\(key)")
        }
        #expect(L("conversation.activity.lane.reasoning") == "Reasoning")
        #expect(L("conversation.activity.steps.count", ["count": 7]) == "7 steps")
        #expect(L("conversation.activity.steps.chipTo", ["name": "Align"]) == "→ to Align")
    }
}

/// thinking.test.tsx: a response still streaming, or kept only as the log's excerpt.
struct ThinkingPartialResponseTests {
    private func json(_ text: String) -> String? { closePartialJson(text)?.jsonString }

    @Test func jsonCutAnywhereClosesIntoWhatWasWrittenSoFar() {
        #expect(json(#"{"verdict":"fixable","issues":"1) The q"#) == #"{"verdict":"fixable","issues":"1) The q"}"#)
        #expect(json(#"{"verdict":"fix"#) == #"{"verdict":"fix"}"#)
        #expect(json(#"{"verdict":"fixable","iss"#) == #"{"verdict":"fixable"}"#)
        #expect(json(#"{"verdict":"fixable","issues":"#) == #"{"verdict":"fixable"}"#)
        #expect(json(#"{"claims":[{"text":"Booth shot"#) == #"{"claims":[{"text":"Booth shot"}]}"#)
        #expect(json(#"{"n": 1."#) == "{}")
        #expect(json(#"{"a":"x\"#) == #"{"a":"x"}"#)
        #expect(json("{") == "{}")
    }

    @Test func onlyAResponseAskedForAsPartialParsesACut() throws {
        let fields = [try #require(ActivityOutputField(json: JSONValue.parse(#"{"key":"verdict","type":"choice"}"#)!))]
        #expect(responseFields(#"{"verdict":"unsa"#, fields) == nil)
        #expect(responseFields(#"{"verdict":"unsa"#, fields, partial: true)?.map { "\($0.0)=\(ActivityFormat.plain($0.1))" } == ["verdict=unsa"])
        #expect(responseFields(#"{"other":1"#, fields, partial: true) == nil)
        #expect(responseFields("Plain prose", fields, partial: true) == nil)
    }

    private static let reviewerFields = #"[{"key":"verdict","label":"Verdict","type":"choice","choices":["approved","fixable","unsafe"]},{"key":"issues","label":"Issues","type":"text"}]"#

    private func log(_ lines: [String]) -> [ActivityEvent] {
        lines.compactMap { JSONValue.parse($0).flatMap(ActivityEvent.init(json:)) }
    }

    @Test func aRunningStepWithFieldsStreamsThemUnderTheirNamesNeverAsJSON() throws {
        let events = log([
            #"{"v":2,"at":0,"type":"turn.start"}"#,
            #"{"v":2,"at":10,"type":"step.start","id":"R:1","kind":"llm","node":"R","name":"Reviewer","fields":\#(Self.reviewerFields)}"#,
            #"{"v":2,"at":900,"type":"step.text","id":"R:1","text":"{\"verdict\":\"fixable\",\"issues\":\"1) The question asks","chars":52}"#,
        ])
        #expect(events.count == 3)
        let row = try #require(thinkingRun(events, view: reduceActivity(events, isLive: true), isLive: true).rows.first)
        #expect(row.last.status == .running)
        let value = try #require(responseFields(row.last.liveText?.text, row.fields, partial: true))
        #expect(value.map(\.0) == ["verdict", "issues"])
        #expect(value.map { ActivityFormat.plain($0.1) } == ["fixable", "1) The question asks"])
    }

    @Test func anItemsJSONLabelFromAnOlderRunReadsAsTheItemsFirstText() throws {
        let events = log([
            #"{"v":2,"at":0,"type":"turn.start"}"#,
            #"{"v":2,"at":10,"type":"step.start","id":"C:1","kind":"llm","node":"C","name":"Check evidence","forEach":"F","branch":1,"label":"{\"reference\": \"Booth acted as part of a Confederate conspiracy.\", \"instead\": \"A…"}"#,
        ])
        let rows = thinkingRun(events, view: reduceActivity(events, isLive: true), isLive: true).rows
        #expect(rows.first?.itemLabel == "Booth acted as part of a Confederate conspiracy.")
        #expect(readableLabel("OpenAI · gpt-5.4-nano") == "OpenAI · gpt-5.4-nano")
    }

    private func reviewer(_ excerpt: String) -> ThinkingRow? {
        let quoted = JSONValue.string(excerpt).jsonString
        let events = log([
            #"{"v":2,"at":0,"type":"turn.start"}"#,
            #"{"v":2,"at":10,"type":"step.start","id":"R:1","kind":"llm","node":"R","name":"Reviewer","fields":\#(Self.reviewerFields)}"#,
            #"{"v":2,"at":900,"type":"step.end","id":"R:1","kind":"llm","node":"R","name":"Reviewer","outcome":"output","duration_ms":890,"developer":{"response_excerpt":\#(quoted)}}"#,
            #"{"v":2,"at":950,"type":"turn.end","outcome":"completed"}"#,
        ])
        return thinkingRun(events, view: reduceActivity(events, isLive: false), isLive: false).rows.first
    }

    @Test func anExcerptStillShowsItsVerdictAndFieldsWithShowAllForTheRest() throws {
        let row = try #require(reviewer(#"{"verdict": "fixable", "issues": "1) The question asks"#))
        #expect(ActivityFormat.rowSummary(row, nil) == "verdict = fixable")
        let text = ActivityFormat.responseText(row, nil)
        let value = try #require(responseFields(text, row.fields, partial: true))
        #expect(value.first { $0.0 == "issues" }.map { ActivityFormat.plain($0.1) } == "1) The question asks")
        // Cut: the whole excerpt doesn't parse, so Show all follows the fields.
        #expect(responseFields(text, row.fields) == nil)
    }

    @Test func aVerdictCutMidWordIsNotAVerdict() throws {
        let row = try #require(reviewer(#"{"verdict": "fixa"#))
        #expect(!ActivityFormat.rowSummary(row, nil).contains("verdict ="))
    }
}

/// thinking.test.tsx: a prompt that carries earlier steps' data, list items and the run's ids.
struct ThinkingPromptAndItemTests {
    private let inputs = [
        ActivityPromptInput(key: "original_query", from: "question"),
        ActivityPromptInput(key: "answers", from: "step", node: "A", name: "Response + claims"),
        ActivityPromptInput(key: "claims", from: "step", node: "B", name: "Extract claims"),
    ]

    @Test func foldsEachJSONBlockIntoTheStepItCameFromInOrder() {
        let text = [
            "Question: Who killed Lincoln?",
            "",
            "Answers, shuffled:",
            #"[{"label": "Answer A", "result": {"answer": "Booth did."}}]"#,
            "",
            "Claims:",
            #"[{"id": "c1", "text": "Booth shot Lincoln."}, {"id": "c2", "text": "In 1865."}]"#,
            "",
            "Align every claim with each answer.",
        ].joined(separator: "\n")
        #expect(promptParts(text, inputs: inputs) == [
            .text("Question: Who killed Lincoln?"),
            .data(name: "Response + claims"),
            .data(name: "Extract claims"),
            .text("Align every claim with each answer."),
        ])
    }

    @Test func aBlockCutAtTheEndOfAnExcerptStillFoldsUnmatchedBlocksNameNoStep() {
        #expect(promptParts(#"Answers:\#n[{"label": "Answer A", "result": {"answer": "Boo"#, inputs: inputs) == [.data(name: nil)])
        #expect(promptParts("Plain question only.", inputs: inputs) == [.text("Plain question only.")])
    }

    @Test func theOpenStepShowsTheProseAndALineNamingTheStepNeverTheJSON() throws {
        let preview = ActivityFormat.promptPreview(
            #"Question: Who killed Lincoln?\#n\#nAnswers:\#n[{"label": "Answer A", "result": {"answer": "Booth did it for the South."}}]"#,
            inputs: Array(inputs.prefix(2)))
        #expect(preview.prose == "Question: Who killed Lincoln?")
        #expect(preview.plus == "Plus what Response + claims wrote")
        #expect(preview.folded)
        let events = try Fixture("claim_comparison").events
        let prompt = try #require(events.first { $0.type == .stepPrompt && $0.id == "NODAE48C22970A6:1" })
        let claim = ActivityFormat.promptPreview(try #require(prompt.prompt), inputs: prompt.inputs ?? [])
        #expect(claim.prose == "Question: Why did John Wilkes Booth assassinate Abraham Lincoln?")
        #expect(claim.plus == "Plus what Response + claims wrote")
    }

    private func fields(_ json: String) -> [ActivityOutputField] {
        JSONValue.parse(json)?.array?.compactMap(ActivityOutputField.init(json:)) ?? []
    }

    @Test func aListItemReadsAsItsFirstRealTextAShortLabelAndTheRestAsFacts() throws {
        let itemFields = fields(#"[{"key":"answer","type":"text"},{"key":"claim","type":"text"},{"key":"confidence","type":"choice","choices":["high","low"]},{"key":"source","label":"Source","type":"text"}]"#)
        let first = StepFieldsView.listItem(JSONValue.parse(#"{"claim":"Booth killed Lincoln.","confidence":"high","source":"general knowledge (widely documented record)"}"#)!, fields: itemFields)
        #expect(first.main == "Booth killed Lincoln.")
        #expect(first.facts.contains("Source: general knowledge (widely documented record)"))
        let second = StepFieldsView.listItem(JSONValue.parse(#"{"answer":"Answer A","claim":"Booth acted for the Confederacy."}"#)!, fields: itemFields)
        #expect(second.main == "Booth acted for the Confederacy.")
        #expect(second.facts == ["Answer: Answer A"])
    }

    @Test func idsNeverShowIdListsDropAsidesGoARepeatOfTheItemTextGoes() throws {
        let matrixFields = fields(#"[{"key":"fact","type":"text"},{"key":"reference","type":"text"},{"key":"labels","type":"text"},{"key":"agree","label":"Agreeing claims","type":"list"}]"#)
        let item = StepFieldsView.listItem(JSONValue.parse(#"{"fact":"Lincoln was assassinated by John Wilkes Booth.","reference":"Lincoln was assassinated by John Wilkes Booth.","labels":"Answer A: agree (c7934a77b6f); Answer B: agree (c6f39e43e77)","agree":["c7934a77b6f","c91d49f12bd"]}"#)!, fields: matrixFields)
        #expect(item.main == "Lincoln was assassinated by John Wilkes Booth.")
        #expect(item.facts == ["Labels: Answer A: agree; Answer B: agree"])
        #expect(withoutIds("Agreeing claims: cb106830910") == "Agreeing claims:")
    }

    @Test func theAlignResponseShowsNoIdsOnTheRealRun() throws {
        let events = try Fixture("claim_comparison").events
        let run = thinkingRun(events, view: reduceActivity(events, isLive: false), isLive: false)
        let align = try #require(run.rows.first { $0.name == "Align" })
        let value = try #require(responseFields(ActivityFormat.responseText(align, nil), align.fields, partial: true))
        let matrix = try #require(value.first { $0.0 == "matrix" }?.1.array)
        let listFields = align.fields?.first { $0.key == "matrix" }?.fields ?? []
        for item in matrix {
            let parts = StepFieldsView.listItem(item, fields: listFields)
            let line = ([parts.main ?? ""] + parts.facts).joined(separator: " ")
            #expect(line.range(of: "c[0-9a-f]{10}", options: .regularExpression) == nil)
        }
    }

    @Test func evidenceGroupsTakeTheStorysNumberAndTitle() throws {
        let events = try Fixture("ask_cited").events
        let view = reduceActivity(events, isLive: false)
        let run = thinkingRun(events, view: view, isLive: false)
        let group = try #require(view.evidence.first)
        let step = try #require(ActivityFormat.stepOf(run, stepId: group.stepId))
        #expect(step.n == 1)
        #expect(step.title == "Agent")
    }

    @Test func theSubagentsResponseIsTheTracesWholeResponse() throws {
        let events = try Fixture("ask_delegate").events
        let run = thinkingRun(events, view: reduceActivity(events, isLive: false), isLive: false)
        let call = try #require(run.rows.flatMap { $0.rounds.flatMap(\.calls) }.first { $0.view.name == "spawn_agent" })
        let last = call.raw?.details?["subagent_trace"]?.array?.last
        #expect(ToolCardFormat.str(last?["response"])?.hasSuffix("the sky mostly appears blue.") == true)
    }
}

/// thinking.test.tsx: the summary's fallback, the Answered row's attachments, a running round's cap.
struct ThinkingSummaryFallbackTests {
    @Test func aShortLineIsTheSummaryElseWhereTheStepSavedIt() throws {
        let events = try Fixture("loop_agent").events
        let rows = thinkingRun(events, view: reduceActivity(events, isLive: false), isLive: false).rows
        let lines = rows.map(collapsed)
        #expect(lines[0].hasPrefix("Research · saved as facts"))
        #expect(lines[1].hasPrefix("Outline · saved as outline"))
        #expect(lines[3].hasPrefix("Critique · pass 1 of 3 · verdict = approved"))
        #expect(lines[4] == "Final check · Ready")
    }

    @Test func answeredCountsTheRunsAttachments() throws {
        let events = try Fixture("ask_delegate").events
        let run = thinkingRun(events, view: reduceActivity(events, isLive: false), isLive: false)
        #expect(ActivityFormat.attachmentCount(run) == 1)
        #expect(L("conversation.activity.steps.attachments", ["count": 1]) == "1 attachment")
        #expect(L("conversation.activity.steps.attachments", ["count": 2]) == "2 attachments")
    }

    @Test func aRunningRoundBorrowsTheCapOfAnEarlierRound() throws {
        let events = try Fixture("ask_delegate").events.filter { !($0.id == "NODF271C9B20016:6" && $0.type == .stepEnd) && $0.type != .turnEnd }
        let run = thinkingRun(events, view: reduceActivity(events, isLive: true, nowMs: 14000), isLive: true, nowMs: 14000)
        let agent = try #require(run.rows.first { $0.name == "Agent" })
        #expect(agent.last.status == .running)
        #expect(agent.last.maxRounds == nil)
        #expect(agent.rounds.first { $0.maxRounds != nil }?.maxRounds == 40)
        #expect(ActivityFormat.roundLabel(agent, agent.last, index: agent.rounds.count - 1) == "Round 6 of 40")
    }
}

/// thinking.test.tsx "a step that waited for the person".
struct ThinkingResumedStepTests {
    @Test func isOneRowOnceTheRunResumesAfterTheReply() {
        let events = [
            #"{"v":2,"at":0,"type":"turn.start"}"#,
            #"{"v":2,"at":258,"type":"step.start","id":"H:1","kind":"input","node":"H","name":"Confirm with a person"}"#,
            #"{"v":2,"at":1568,"type":"step.end","id":"H:1","kind":"input","node":"H","name":"Confirm with a person","duration_ms":1310,"interrupted":true}"#,
            #"{"v":2,"at":1602,"type":"step.start","id":"H:2","kind":"input","node":"H","name":"Confirm with a person"}"#,
            #"{"v":2,"at":1624,"type":"step.end","id":"H:2","kind":"input","node":"H","name":"Confirm with a person","duration_ms":21}"#,
            #"{"v":2,"at":1700,"type":"step.start","id":"A:1","kind":"llm","node":"A","name":"Agent"}"#,
            #"{"v":2,"at":5400,"type":"step.end","id":"A:1","kind":"llm","node":"A","name":"Agent","outcome":"answer","duration_ms":3700}"#,
            #"{"v":2,"at":5557,"type":"turn.end","outcome":"completed","duration_ms":5557}"#,
        ].compactMap { JSONValue.parse($0).flatMap(ActivityEvent.init(json:)) }
        #expect(events.count == 8)
        let rows = thinkingRun(events, view: reduceActivity(events, isLive: false), isLive: false).rows
        #expect(rows.map(\.name) == ["Confirm with a person", "Agent"])
        #expect(rows.map(\.status) == [.done, .done])
        #expect(rows.map(\.rounds.count) == [2, 1])
    }
}

/// coding.test.tsx: a Coding agent step (the Mac app's runner did the work) is a row of its own: its
/// title names the CLI and workspace, its line says what it changed, it opens to what the agent did,
/// its answer, the files it changed and its usage, and its time counts as Coding, never Reasoning.
private func codingLog(_ lines: [String]) -> [ActivityEvent] {
    lines.compactMap { JSONValue.parse($0).flatMap(ActivityEvent.init(json:)) }
}

private func codingRow(_ events: [ActivityEvent], live: Bool = false, nowMs: Int? = nil,
                       stopReason: String? = nil) throws -> ThinkingRow {
    let view = reduceActivity(events, isLive: live, nowMs: nowMs, stopReason: stopReason)
    let run = thinkingRun(events, view: view, isLive: live, nowMs: nowMs, stopReason: stopReason)
    return try #require(run.rows.first { $0.kind == "coding" })
}

private func lineText(_ event: ActivityCodingEvent) -> String {
    switch event.type {
    case "command": return "$ \(event.command ?? "") [\(event.status ?? "finished")\(event.exitCode.map { " \($0)" } ?? "")]"
    case "file_read", "file_edit", "message": return "\(event.type) \(event.path ?? event.text ?? "")"
    default: return "\(event.type) \(event.tool ?? event.text ?? "")"
    }
}

struct ActivityCodingStepTests {
    @Test func theGoldenLogIsOneRowTitledForItsAgentAndWorkspaceWithItsDurationAndLane() throws {
        let fixture = try Fixture("coding_step")
        #expect(fixture.events.contains { $0.type == .stepCoding })
        let view = fixture.reduce()
        let run = thinkingRun(fixture.events, view: view, isLive: false)
        let coding = run.rows.filter { $0.kind == "coding" }
        #expect(coding.count == 1)
        let row = try #require(coding.first)
        #expect(row.status == .done)
        #expect(row.durationMs == 9800)
        #expect(row.coding?.agent == "claude-code")
        #expect(row.coding?.workspace == "website")
        #expect(row.coding?.ending == .finished)
        #expect(row.coding?.events.map(\.type) == ["message", "file_read", "file_edit", "command"])
        #expect(run.timeline?.legend.map(\.lane).contains(.coding) == true)
        #expect(view.phases.first { $0.id == .coding }?.ms == 9800)
        #expect(!view.beats.contains { $0.id == "NODCODER001:1" })
        #expect(view.status == .done)
        #expect(view.totalMs == 13000)
        #expect(view.beats.last?.typeName == "answer")
        #expect(collapsed(row) == "Claude Code in website · changed 1 file · +1 −1")
        #expect(ActivityFormat.duration(row.durationMs) == "9.8s")
        #expect(AppTheme.nodeColor(kind: row.kind, nodeType: row.nodeType) == AppTheme.accentFuchsia)
    }

    @Test func theGoldenLogOpensToWhatItDidItsAnswerFilesAndUsage() throws {
        let fixture = try Fixture("coding_step")
        let coding = try #require(try codingRow(fixture.events).coding)
        #expect(StepCodingDetail.hasContent(coding))
        #expect(StepCodingDetail.lines(coding).map(lineText) == [
            "message Looking at the failing test.",
            "file_read src/pricing.test.ts",
            "file_edit src/pricing.test.ts",
            "$ npm test [finished 0]",
        ])
        #expect(coding.answer == "The test still expected the old 'Pro' label. I changed it to 'Team'; all 214 tests pass.")
        #expect(coding.filesChanged == [try #require(ActivityFileChange(json: JSONValue.parse(#"{"path":"src/pricing.test.ts","added":1,"removed":1}"#)!))])
        #expect(ActivityFormat.codingUsage(try #require(coding.usage)) == "18,200 tokens in · 950 out · $0.06")
        #expect(ActivityFormat.billedTo(coding.agent) == "Billed to your own Claude login or Anthropic API key, not to Unbiase AI.")
    }

    /// Real runs from the Mac app, one per CLI (UA-197): the collapsed line, the opened row and the
    /// time bar read as the web's thinking panel showed them for the same chat.
    @Test(arguments: [
        ("coding_claude_code", "Claude Code in ua197claudecode2d48e4 · changed 1 file · +1 −1", "11s",
         ["file_read calc.py", "file_edit calc.py", "$ python3 -B -c 'import calc; print(calc.add(2, 3))' [finished 0]"],
         "I changed `add` in `calc.py`", "calc.py",
         "35,539 tokens in · 494 out · $0.0029", "Billed to your own Claude login or Anthropic API key, not to Unbiase AI.", 11174),
        ("coding_codex", "Codex in ua197codex1a52de · changed 1 file · +1 −1", "11s",
         ["message I’ll make the single requested line replacement directly.", "file_edit greet.txt"],
         "Updated `greet.txt` to `Hello, Unbiase`.", "greet.txt",
         "13,958 tokens in · 132 out", "Billed to your own ChatGPT login or OpenAI API key, not to Unbiase AI.", 11453),
        ("coding_opencode", "OpenCode in ua197opencode89a8a5 · changed 1 file · +1 −1", "16s",
         ["file_read notes.md", "file_read notes.md", "file_edit notes.md"],
         "Updated `notes.md`: changed `Status: draft` to `Status: done`.", "notes.md",
         "5,038 tokens in · 308 out · $0.0000", "Not billed to you or to Unbiase AI: OpenCode runs only its free models.", 15907),
    ])
    func aRealRunOfEachCLIReadsAsTheWebShowsIt(name: String, line: String, time: String, did: [String], answer: String,
                                              file: String, usage: String, billed: String, codingMs: Int) throws {
        let fixture = try Fixture(name)
        #expect(fixture.events.filter { $0.type == .stepCoding }.allSatisfy { !($0.codingEvents ?? []).isEmpty })
        let view = fixture.reduce()
        let run = thinkingRun(fixture.events, view: view, isLive: false)
        #expect(run.rows.map(\.kind) == ["coding", "llm"])
        let row = run.rows[0]
        let coding = try #require(row.coding)
        #expect(row.status == .done)
        #expect(coding.ending == .finished)
        #expect(collapsed(row) == line)
        #expect(ActivityFormat.duration(row.durationMs) == time)
        // Opened: never an empty space.
        #expect(StepCodingDetail.hasContent(coding))
        #expect(StepCodingDetail.lines(coding).map(lineText) == did)
        #expect(coding.answer?.hasPrefix(answer) == true)
        #expect(coding.filesChanged.map(\.path) == [file])
        #expect(ActivityFormat.codingUsage(try #require(coding.usage)) == usage)
        #expect(ActivityFormat.billedTo(coding.agent) == billed)
        // The time bar: the coding step's time is Coding, the answer's Reasoning.
        let timeline = try #require(run.timeline)
        #expect(timeline.segments.map(\.lane) == [.coding, .reasoning])
        #expect(timeline.legend.map(\.lane) == [.coding, .reasoning])
        #expect(timeline.legend.first.map { Int($0.ms) } == codingMs)
        #expect(timeline.legend.map { ActivityFormat.laneLabel($0.lane) } == ["Coding", "Reasoning"])
        #expect(view.phases.first { $0.id == .coding }?.ms == codingMs)
        #expect(!view.phases.contains { $0.id == .reason && $0.ms >= codingMs })
        #expect(!view.beats.contains { $0.id == row.id })
    }

    private static let start = #"{"v":2,"at":0,"type":"step.start","id":"C:1","kind":"coding","node":"C","name":"Fix it","node_type":"CODING_AGENT","agent":"claude-code","workspace":"genai-proxy-service"}"#
    private static let turnStart = #"{"v":2,"at":0,"type":"turn.start"}"#
    private static let turnEnd = #"{"v":2,"at":6100,"type":"turn.end","outcome":"completed"}"#
    private static let everything = [
        #"{"seq":1,"type":"message","text":"Looking at the failing test."}"#,
        #"{"seq":2,"type":"file_read","path":"src/pricing.test.ts"}"#,
        #"{"seq":3,"type":"command","status":"started","command":"npm test"}"#,
        #"{"seq":4,"type":"command","status":"finished","command":"npm test","exitCode":1,"text":"1 failing"}"#,
        #"{"seq":5,"type":"file_edit","path":"src/pricing.test.ts"}"#,
        #"{"seq":6,"type":"command","status":"refused","command":"rm -rf build","text":"not allowed at Edit files"}"#,
        #"{"seq":7,"type":"command","command":"npm test","exitCode":0,"text":"214 passing"}"#,
        #"{"seq":8,"type":"tool","tool":"mcp__linear__get_issue","status":"used","text":"UA-12: Pricing label"}"#,
        #"{"seq":9,"type":"usage","text":"18200 tokens in, 950 out, $0.0600"}"#,
        #"{"seq":10,"type":"final","text":"Changed the label to Team; all tests pass."}"#,
    ]
    private static func batch(_ events: ArraySlice<String>, at: Int = 500) -> String {
        #"{"v":2,"at":\#(at),"type":"step.coding","id":"C:1","node":"C","events":[\#(events.joined(separator: ","))]}"#
    }
    private static func end(_ extra: String = "") -> String {
        #"{"v":2,"at":6000,"type":"step.end","id":"C:1","kind":"coding","node":"C","name":"Fix it","duration_ms":6000,"agent":"claude-code"\#(extra.isEmpty ? "" : "," + extra)}"#
    }
    private static let finishedEnd = end(#""exit_status":0,"files_changed":[{"path":"src/pricing.test.ts","added":1,"removed":1},{"path":"src/plans.ts","added":4,"removed":0}],"usage":{"inputTokens":200,"cacheReadTokens":18000,"outputTokens":950,"costUsd":0.06},"response":"Changed the label to Team; all tests pass.""#)

    @Test func showsEachThingItDidTheAnswerTheFilesChangedAndUsage() throws {
        let row = try codingRow(codingLog([Self.turnStart, Self.start, Self.batch(Self.everything[...]), Self.finishedEnd, Self.turnEnd]))
        let coding = try #require(row.coding)
        let lines = StepCodingDetail.lines(coding)
        // A started command is replaced by its finish.
        #expect(lines.map(lineText) == [
            "message Looking at the failing test.",
            "file_read src/pricing.test.ts",
            "$ npm test [finished 1]",
            "file_edit src/pricing.test.ts",
            "$ rm -rf build [refused]",
            "$ npm test [finished 0]",
            "tool mcp__linear__get_issue",
        ])
        let mcp = try #require(ActivityFormat.mcpParts(lines.last?.tool))
        #expect(L("conversation.activity.coding.mcp", ["server": mcp.server, "tool": mcp.tool]) == "get_issue on linear")
        #expect(L("conversation.activity.coding.exit", ["code": 1]) == "exit 1")
        #expect(coding.answer == "Changed the label to Team; all tests pass.")
        #expect(ActivityFormat.codingUsage(try #require(coding.usage)) == "18,200 tokens in · 950 out · $0.06")
        #expect(ActivityFormat.rowSummary(row, nil) == "changed 2 files · +5 −1")
        #expect(ActivityFormat.rowTitle(row) == "Claude Code in genai-proxy-service")
    }

    @Test(arguments: [
        ("claude-code", "Claude Code", "Billed to your own Claude login or Anthropic API key, not to Unbiase AI."),
        ("codex", "Codex", "Billed to your own ChatGPT login or OpenAI API key, not to Unbiase AI."),
        ("opencode", "OpenCode", "Not billed to you or to Unbiase AI: OpenCode runs only its free models."),
        ("aider", "aider", "Billed to your own account, not to Unbiase AI."),
    ])
    func saysWhoEachCLIsUsageIsBilledTo(agent: String, name: String, billed: String) throws {
        let start = Self.start.replacingOccurrences(of: #""agent":"claude-code""#, with: #""agent":"\#(agent)""#)
        let end = Self.end(#""usage":{"inputTokens":1,"outputTokens":1}"#).replacingOccurrences(of: #""agent":"claude-code""#, with: #""agent":"\#(agent)""#)
        let row = try codingRow(codingLog([Self.turnStart, start, Self.batch([]), end]))
        #expect(ActivityFormat.rowTitle(row) == "\(name) in genai-proxy-service")
        #expect(ActivityFormat.billedTo(row.coding?.agent) == billed)
        #expect(row.coding.map(StepCodingDetail.hasContent) == true)
    }

    @Test func runningTheRowTicksAndSaysWhatTheAgentIsDoingNow() throws {
        let events = codingLog([Self.turnStart, Self.start, Self.batch(Self.everything[0..<3])])
        let row = try codingRow(events, live: true, nowMs: 2000)
        #expect(row.status == .running)
        #expect(row.coding?.ending == .running)
        #expect(ActivityFormat.rowSummary(row, nil) == "running npm test")
        let lines = StepCodingDetail.lines(try #require(row.coding))
        #expect(lines.last.map(lineText) == "$ npm test [started]")
        #expect(L("conversation.activity.coding.commandRunning") == "running")
        let view = reduceActivity(events, isLive: true, nowMs: 2000)
        #expect(view.current == .tool(name: "Fix it"))
        #expect(view.phases.first { $0.id == .coding }?.running == true)
        let editing = codingLog([Self.turnStart, Self.start, Self.batch([#"{"seq":1,"type":"file_edit","path":"/Users/a/site/src/app.ts"}"#])])
        #expect(ActivityFormat.rowSummary(try codingRow(editing, live: true, nowMs: 900), nil) == "editing app.ts")
    }

    @Test func aRowWithNothingToShowYetCantBeOpened() throws {
        let row = try codingRow(codingLog([Self.turnStart, Self.start]), live: true, nowMs: 300)
        #expect(ActivityFormat.rowSummary(row, nil) == "working")
        #expect(StepCodingDetail.hasContent(try #require(row.coding)) == false)
    }

    @Test func finishedWithNoChange() throws {
        let row = try codingRow(codingLog([Self.turnStart, Self.start, Self.batch([]), Self.end(#""exit_status":0,"files_changed":[]"#), Self.turnEnd]))
        #expect(row.status == .done)
        #expect(ActivityFormat.rowSummary(row, nil) == "changed no files")
    }

    @Test func failedWithItsMessageInTheAppsWords() throws {
        let row = try codingRow(codingLog([Self.turnStart, Self.start, Self.end(#""error":"Claude Code isn't installed on this Mac.","error_code":"CODING_AGENT_CLI_MISSING","error_params":{"agent":"Claude Code"}"#)]))
        #expect(row.status == .failed)
        #expect(row.coding?.ending == .failed)
        #expect(ActivityFormat.rowSummary(row, nil) == "Claude Code isn't installed on this Mac.")
        #expect(row.coding.map(ActivityFormat.codingError) == "Claude Code isn't installed on this Mac.")
        #expect(row.coding.map(StepCodingDetail.hasContent) == true)
    }

    @Test func stoppedOnTheMac() throws {
        let row = try codingRow(codingLog([Self.turnStart, Self.start, Self.batch(Self.everything[0..<2]), Self.end(#""error":"The coding agent was stopped on the Mac.","error_code":"CODING_AGENT_STOPPED""#)]))
        #expect(row.status == .stopped)
        #expect(row.coding?.ending == .stopped)
        #expect(ActivityFormat.rowSummary(row, nil) == "stopped")
        #expect(L("conversation.activity.coding.stoppedNote") == "Stopped before it finished.")
    }

    @Test func stoppedByThePersonTheOpenStepReadsStopped() throws {
        let row = try codingRow(codingLog([Self.turnStart, Self.start, Self.batch(Self.everything[0..<2])]), stopReason: "cancelled")
        #expect(row.status == .stopped)
        #expect(ActivityFormat.rowSummary(row, nil) == "stopped")
    }

    @Test func disconnectedAndTimeLimit() throws {
        let gone = try codingRow(codingLog([Self.turnStart, Self.start, Self.end(#""error":"The Mac app stopped responding while the coding agent worked.","error_code":"CODING_AGENT_DISCONNECTED""#)]))
        #expect(gone.status == .failed)
        #expect(ActivityFormat.rowSummary(gone, nil) == "the Mac app disconnected")
        #expect(gone.coding.map(ActivityFormat.codingError)?.hasPrefix("The Mac app stopped responding") == true)
        let late = try codingRow(codingLog([Self.turnStart, Self.start, Self.end(#""error":"The coding agent didn't finish within its 20-minute time limit.","error_code":"CODING_AGENT_TIME_LIMIT","error_params":{"minutes":"20"}"#)]))
        #expect(late.status == .failed)
        #expect(ActivityFormat.rowSummary(late, nil) == "time limit reached")
        #expect(late.coding.map(ActivityFormat.codingError)?.contains("20-minute time limit") == true)
    }

    @Test func theLastMessageWhenItIsTheAnswerShowsOnceAsTheAnswer() throws {
        let answer = "Changed the label to Team; all tests pass."
        let row = try codingRow(codingLog([Self.turnStart, Self.start,
            Self.batch([#"{"seq":1,"type":"message","text":"Looking at it."}"#, #"{"seq":2,"type":"message","text":"\#(answer)"}"#, #"{"seq":3,"type":"final","text":"\#(answer)"}"#]),
            Self.end(#""exit_status":0,"files_changed":[],"response":"\#(answer)""#)]))
        let coding = try #require(row.coding)
        #expect(StepCodingDetail.lines(coding).map(lineText) == ["message Looking at it."])
        #expect(coding.answer == answer)
    }

    @Test func aBatchSentTwiceShowsEachEventOnce() throws {
        let row = try codingRow(codingLog([Self.turnStart, Self.start, Self.batch(Self.everything[0..<2]), Self.batch(Self.everything[0..<2]), Self.finishedEnd]))
        #expect(StepCodingDetail.lines(try #require(row.coding)).filter { $0.type == "file_read" }.count == 1)
    }

    @Test func hasItsCodingColourInBothThemesForItsLaneItsPhaseAndItsDot() {
        func hex(_ color: UIColor, _ style: UIUserInterfaceStyle) -> String {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            color.resolvedColor(with: UITraitCollection(userInterfaceStyle: style)).getRed(&r, green: &g, blue: &b, alpha: &a)
            return String(format: "#%02x%02x%02x", Int((r * 255).rounded()), Int((g * 255).rounded()), Int((b * 255).rounded()))
        }
        #expect(hex(AppTheme.UI.accentFuchsia, .light) == "#c2189f")
        #expect(hex(AppTheme.UI.accentFuchsia, .dark) == "#ff6fdc")
        #expect(AppTheme.lane(.coding) == AppTheme.accentFuchsia)
        #expect(AppTheme.activityPhase(.coding) == AppTheme.accentFuchsia)
        #expect(AppTheme.nodeColor(kind: "coding", nodeType: nil) == AppTheme.accentFuchsia)
        #expect(L("conversation.activity.phase.coding") == "Coding")
        #expect(L("conversation.activity.coding.changed", ["count": 1, "added": 1, "removed": 0]) == "changed 1 file · +1 −0")
        #expect(L("conversation.activity.coding.moreFiles", ["count": 2]) == "and 2 more files")
    }
}

/// A reply stopped before its log ended: "Stopped after" is when it was stopped, not its last
/// event's time (UA-223, the library's UA-206 fix).
@MainActor
struct ActivityStoppedClockTests {
    private func events(_ lines: [String]) -> [ActivityEvent] {
        lines.compactMap { JSONValue.parse($0).flatMap(ActivityEvent.init(json:)) }
    }

    /// The model writes from 0.4s; its last timed event is at 2.7s.
    private var writing: [ActivityEvent] {
        events([
            #"{"v":2,"at":0,"type":"turn.start"}"#,
            #"{"v":2,"at":400,"type":"step.start","id":"A:1","kind":"llm","node":"A","name":"Agent"}"#,
            #"{"v":2,"at":2700,"type":"step.writing","id":"A:1"}"#,
        ])
    }

    private func header(_ view: ActivityView) -> String { ActivityFormat.header(view).title }
    private func stoppedAfter(_ ms: Int) -> String {
        L("conversation.activity.header.stoppedAfter", ["time": ActivityFormat.duration(ms)])
    }

    @Test func runsToWhereTheClockStoodWhenTheReplyWasStopped() {
        let log = writing
        let view = reduceActivity(log, isLive: false, nowMs: 4100, stopReason: "cancelled")
        let run = thinkingRun(log, view: view, isLive: false, nowMs: 4100, stopReason: "cancelled")
        #expect(view.status == .stopped)
        #expect(view.totalMs == 4100)
        #expect(view.beats.map(\.durationMs) == [3700])
        #expect(run.rows[0].status == .stopped)
        #expect(run.rows[0].durationMs == 3700)
        #expect(run.timeline?.totalMs == 4100)
        #expect(header(view) == stoppedAfter(4100))
    }

    @Test func runsToItsLastEventWhenNoClockSawItStop() {
        let log = writing
        let view = reduceActivity(log, isLive: false, stopReason: "cancelled")
        let run = thinkingRun(log, view: view, isLive: false, stopReason: "cancelled")
        #expect(view.totalMs == 2700)
        #expect(run.rows[0].durationMs == 2300)
        #expect(run.timeline?.totalMs == 2700)
    }

    @Test func aTurnThatLoggedItsEndKeepsItsOwnTimeAndSaysThoughtFor() {
        let log = writing + events([
            #"{"v":2,"at":3000,"type":"step.end","id":"A:1","kind":"llm","node":"A","name":"Agent","duration_ms":2600,"outcome":"answer"}"#,
            #"{"v":2,"at":3010,"type":"turn.end","duration_ms":3010,"outcome":"completed"}"#,
        ])
        let view = reduceActivity(log, isLive: false, nowMs: 4100)
        let run = thinkingRun(log, view: view, isLive: false, nowMs: 4100)
        #expect(view.status == .done)
        #expect(view.totalMs == 3010)
        #expect(run.rows[0].durationMs == 2600)
        #expect(run.timeline?.totalMs == 3010)
        #expect(header(view) == L("conversation.activity.header.thoughtFor", ["time": ActivityFormat.duration(3010)]))
    }

    @Test func theClockHoldsWhereItStoodWhenTheReplyStopped() {
        let log = writing
        let clock = TurnClock()
        let t0 = Date(timeIntervalSince1970: 1_000)
        let anchor = TurnClock.Anchor(at: 2700, date: t0)
        #expect(clock.reading(log, isLive: true, anchor: anchor, at: t0.addingTimeInterval(1.4)) == 4100)
        // Stop: the clock holds there, and the header says so instead of jumping back to 2.7s.
        #expect(clock.reading(log, isLive: false, anchor: anchor, at: t0.addingTimeInterval(1.4)) == 4100)
        #expect(clock.reading(log, isLive: false, anchor: anchor, at: t0.addingTimeInterval(9)) == 4100)
        let now = clock.reading(log, isLive: false, anchor: anchor, at: t0.addingTimeInterval(20))
        #expect(header(reduceActivity(log, isLive: false, nowMs: now, stopReason: "cancelled")) == stoppedAfter(4100))
    }

    @Test func aPanelShownAgainForTheSameLogKeepsThatTime() {
        let log = events([
            #"{"v":2,"at":0,"type":"turn.start"}"#,
            #"{"v":2,"at":500,"type":"step.start","id":"B:1","kind":"llm","node":"B","name":"Agent"}"#,
            #"{"v":2,"at":2900,"type":"step.writing","id":"B:1"}"#,
        ])
        let t0 = Date(timeIntervalSince1970: 2_000)
        let anchor = TurnClock.Anchor(at: 2900, date: t0)
        let first = TurnClock()
        _ = first.reading(log, isLive: true, anchor: anchor, at: t0.addingTimeInterval(6.1))
        #expect(first.reading(log, isLive: false, anchor: anchor, at: t0.addingTimeInterval(6.1)) == 9000)
        // Another vendor shown, then this one again: a new panel for the same log.
        let again = TurnClock()
        #expect(again.reading(log, isLive: false, anchor: TurnClock.Anchor(at: 0, date: t0), at: t0.addingTimeInterval(60)) == 9000)
    }

    @Test func eventsThatArriveAfterTheStopKeepTheHeldTimeAndALaterEndWins() {
        let log = writing
        let clock = TurnClock()
        let t0 = Date(timeIntervalSince1970: 3_000)
        let anchor = TurnClock.Anchor(at: 2700, date: t0)
        _ = clock.reading(log, isLive: true, anchor: anchor, at: t0.addingTimeInterval(1.4))
        _ = clock.reading(log, isLive: false, anchor: anchor, at: t0.addingTimeInterval(1.4))
        // The step's end at the server's stop, a moment after the click.
        let ended = log + events([
            #"{"v":2,"at":4221,"type":"step.end","id":"A:1","kind":"llm","node":"A","name":"Agent","duration_ms":3821,"interrupted":true,"outcome":"empty"}"#,
        ])
        let now = clock.reading(ended, isLive: false, anchor: anchor, at: t0.addingTimeInterval(5))
        #expect(now == 4100)
        #expect(header(reduceActivity(ended, isLive: false, nowMs: now, stopReason: "cancelled")) == stoppedAfter(4221))
    }

    @Test func anotherLogHasItsOwnEnd() {
        let log = writing
        let clock = TurnClock()
        let t0 = Date(timeIntervalSince1970: 4_000)
        let anchor = TurnClock.Anchor(at: 2700, date: t0)
        _ = clock.reading(log, isLive: true, anchor: anchor, at: t0.addingTimeInterval(1.4))
        _ = clock.reading(log, isLive: false, anchor: anchor, at: t0.addingTimeInterval(1.4))
        // A log the panel never saw stop, such as one the server saved differently.
        let other = events([
            #"{"v":2,"at":0,"type":"turn.start"}"#,
            #"{"v":2,"at":300,"type":"step.start","id":"C:1","kind":"llm","node":"C","name":"Agent"}"#,
            #"{"v":2,"at":2600,"type":"step.writing","id":"C:1"}"#,
        ])
        #expect(clock.reading(other, isLive: false, anchor: anchor, at: t0.addingTimeInterval(5)) == nil)
        #expect(TurnClock().reading(other, isLive: false, anchor: anchor, at: t0) == nil)
        #expect(header(reduceActivity(other, isLive: false, stopReason: "cancelled")) == stoppedAfter(2600))
    }

    @Test func stoppedWhileItWaitsOnThePersonItKeepsTheTimeTheWaitBegan() {
        let waiting = events([
            #"{"v":2,"at":0,"type":"turn.start"}"#,
            #"{"v":2,"at":400,"type":"step.start","id":"A:1","kind":"llm","node":"A","name":"Agent"}"#,
            #"{"v":2,"at":3000,"type":"step.end","id":"A:1","kind":"llm","node":"A","name":"Agent","duration_ms":2600,"interrupted":true}"#,
        ])
        let clock = TurnClock()
        let t0 = Date(timeIntervalSince1970: 5_000)
        let anchor = TurnClock.Anchor(at: 3000, date: t0)
        // The clock stands still for the whole wait.
        #expect(clock.reading(waiting, isLive: true, anchor: anchor, at: t0.addingTimeInterval(8)) == 3000)
        // Stopped 9s into the wait: it says when the wait began.
        let now = clock.reading(waiting, isLive: false, anchor: anchor, at: t0.addingTimeInterval(9))
        #expect(now == 3000)
        #expect(header(reduceActivity(waiting, isLive: false, nowMs: now, stopReason: "cancelled")) == stoppedAfter(3000))
    }

    @Test func aReplyThatFinishedSaysThoughtForWithItsOwnTime() {
        let log = writing + events([
            #"{"v":2,"at":5200,"type":"step.end","id":"A:1","kind":"llm","node":"A","name":"Agent","duration_ms":4800,"outcome":"answer"}"#,
            #"{"v":2,"at":5210,"type":"turn.end","duration_ms":5210,"outcome":"completed"}"#,
        ])
        let clock = TurnClock()
        let t0 = Date(timeIntervalSince1970: 6_000)
        let anchor = TurnClock.Anchor(at: 5210, date: t0)
        _ = clock.reading(log, isLive: true, anchor: anchor, at: t0.addingTimeInterval(0.2))
        let now = clock.reading(log, isLive: false, anchor: anchor, at: t0.addingTimeInterval(0.4))
        let view = reduceActivity(log, isLive: false, nowMs: now)
        #expect(view.status == .done)
        #expect(header(view) == L("conversation.activity.header.thoughtFor", ["time": ActivityFormat.duration(5210)]))
    }
}
