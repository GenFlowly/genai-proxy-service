import Testing
import Foundation
@testable import AI_Wrapper

/// Approvals: every way a run asks the person (HitlFixtures, copies of
/// retrieval-server/tests/fixtures/hitl) and how the thinking panel reads an Approval step and
/// a gated call (ActivityFixtures' approval_* and tool_approval_mixed).
private final class FixtureBundle {}

private func fixtureData(_ name: String, _ folder: String) throws -> Data {
    let bundle = Bundle(for: FixtureBundle.self)
    let url = try #require(bundle.url(forResource: name, withExtension: "json")
        ?? bundle.url(forResource: name, withExtension: "json", subdirectory: folder))
    return try Data(contentsOf: url)
}

private func request(_ name: String) throws -> AwaitingInput {
    let object = try JSONSerialization.jsonObject(with: try fixtureData(name, "HitlFixtures"))
    return AwaitingInput(frame: try #require(object as? [String: Any]))
}

private func answer(_ name: String) throws -> [String: String] {
    let object = try JSONSerialization.jsonObject(with: try fixtureData(name, "HitlFixtures"))
    return try #require(object as? [String: String])
}

private func activity(_ name: String) throws -> (events: [ActivityEvent], stopReason: String?) {
    let json = try #require(JSONValue.parse(try fixtureData(name, "ActivityFixtures")))
    return (json["events"]?.array?.compactMap(ActivityEvent.init(json:)) ?? [], json["stop_reason"]?.string)
}

struct ApprovalRequestTests {
    @Test func anApprovalRequestCarriesItsRoundTheShownTextAndWhetherChangesAreOffered() throws {
        let round1 = try request("request_approval_round1")
        #expect(round1.kind == .approval)
        #expect(round1.isDecision)
        #expect(round1.requestId == "NOD3A1F0C2B9E77:1")
        #expect(round1.question == "Send this email?")
        #expect(round1.shownName == "Draft")
        #expect((round1.round, round1.maxRounds, round1.canChange) == (1, 3, true))
        #expect(round1.content?.hasPrefix("Subject: Fence-painting quote visit") == true)
        #expect(try request("request_approval_last_round").canChange == false)
    }

    @Test func aToolRequestListsItsArgumentsSearchFirstAndTheReasonLast() throws {
        let call = try request("request_tool_approval_call1_of2")
        #expect(call.kind == .toolApproval)
        #expect((call.tool, call.label, call.index, call.count) == ("web_search", "Web search", 1, 2))
        #expect(call.args.first?.key == "query")
        #expect(call.args.last?.key == "purpose")
        #expect(call.args.first { $0.key == "days" }?.value == "14")
    }

    @Test func aRequestFromAHiddenReplyBringsThatReplyIntoView() {
        #expect(ResponseGroupView.vendors(showing: "XAI", shown: ["OPENAI"], maxVendors: 1) == ["XAI"])
        #expect(ResponseGroupView.vendors(showing: "XAI", shown: ["OPENAI", "GEMINI"], maxVendors: 2) == ["XAI", "OPENAI"])
        #expect(ResponseGroupView.vendors(showing: "OPENAI", shown: ["OPENAI"], maxVendors: 1) == nil)
    }

    @Test func questionsAreAnsweredWithAReply() throws {
        let askUser = try request("request_ask_user")
        #expect(askUser.kind == .askUser)
        #expect(!askUser.isDecision)
        #expect(askUser.prompt == "Which ZIP code should I check prices for?")
        #expect(try request("request_human_input").kind == .humanInput)
    }

    /// VoiceOver hears the question, then a field named for it, then Send, as the web's
    /// `aria-label`s read; nothing in the dock carries a label of its own for the whole box.
    @Test func voiceOverReadsTheQuestionAndAFieldNamedForIt() throws {
        let askUser = try request("request_ask_user")
        #expect(RunRequestDockView.question(for: askUser) == "Which ZIP code should I check prices for?")
        #expect(RunRequestDockView.fieldLabel(for: askUser) == "Which ZIP code should I check prices for?")
        #expect(RunRequestDockView.fieldLabel(for: try request("request_human_input")) == "Input is needed to continue.")
        #expect(RunRequestDockView.fieldLabel(for: try request("request_approval_round1")) == "What should change?")
        #expect(L("conversation.approval.send") == "Send")
    }

    @Test func answersMatchTheContractByteForByte() throws {
        let round1 = try request("request_approval_round1")
        #expect(round1.decision("approve") == (try answer("answer_approve")))
        #expect(round1.decision("reject") == (try answer("answer_reject")))
        #expect(round1.decision("changes", note: "  Suggest 10am on Thursday, and make it a bit shorter. ")
                == (try answer("answer_changes")))
        let call = try request("request_tool_approval_call1_of2")
        #expect(call.decision("approve") == (try answer("answer_tool_approve")))
        #expect(call.decision("changes", note: "Look for solid-color stain, not paint.") == (try answer("answer_tool_changes")))
        #expect(try request("request_ask_user").reply("98103") == (try answer("answer_ask_user_reply")))
        #expect(try request("request_human_input").reply("It is a 10 m wooden fence, already sanded.")
                == (try answer("answer_human_input_reply")))
    }

    @Test func aNoteIsOnlySentWithAskForChanges() throws {
        let round1 = try request("request_approval_round1")
        #expect(round1.decision("approve", note: "ignored")["note"] == nil)
        #expect(round1.decision("changes", note: "   ")["note"] == nil)
    }
}

struct ApprovalActivityTests {
    @Test func eachAnsweredRoundIsARowWithItsDecisionAndTheWaitFoldsIntoIt() throws {
        let (events, _) = try activity("approval_changes_then_approved")
        let view = reduceActivity(events, isLive: false)
        let rows = thinkingRun(events, view: view, isLive: false).rows.filter { $0.kind == "approval" }
        #expect(rows.map { $0.approval?.outcome } == ["changes", "approved"])
        let first = try #require(rows.first?.approval)
        #expect((first.round, first.maxRounds, first.question, first.shown) == (1, 3, "Send this email?", "Draft"))
        #expect(first.note == "Suggest 10am on Thursday, and make it a bit shorter.")
        #expect(first.sentBack == "Draft")
        #expect(ActivityFormat.rowTitle(rows[1]) == "Approval · round 2")
        #expect(ActivityFormat.rowSummary(rows[0], nil) == "you asked for changes")
        #expect(ActivityFormat.rowSummary(rows[1], nil) == "approved")
    }

    @Test func rejectedNoReplyAndStoppedWhileWaitingReadAsSuch() throws {
        func summary(_ name: String) throws -> String {
            let (events, stopReason) = try activity(name)
            let view = reduceActivity(events, isLive: false, stopReason: stopReason)
            let row = try #require(thinkingRun(events, view: view, isLive: false, stopReason: stopReason).rows.first { $0.kind == "approval" })
            return ActivityFormat.rowSummary(row, nil)
        }
        #expect(try summary("approval_rejected") == "rejected")
        #expect(try summary("approval_no_reply") == "no reply in time")
        #expect(try summary("approval_stopped_while_waiting") == "you stopped it")
    }

    @Test func whileTheLiveRunWaitsTheHeaderSaysSo() throws {
        let (events, _) = try activity("approval_changes_then_approved")
        let firstPause = try #require(events.firstIndex { $0.type == .stepEnd && $0.interrupted })
        let view = reduceActivity(Array(events[...firstPause]), isLive: true)
        #expect(view.waiting)
        #expect(ActivityFormat.header(view).title == "Waiting for you")
        #expect(!reduceActivity(events, isLive: false).waiting)
    }

    @Test func gatedCallsSayWhatThePersonAnsweredAndOnlyApprovedOnesCountAsSearches() throws {
        let (events, _) = try activity("tool_approval_mixed")
        let view = reduceActivity(events, isLive: false)
        #expect(view.searchesUsed == 1)
        let calls = thinkingRun(events, view: view, isLive: false).rows.flatMap { $0.rounds.flatMap(\.calls) }
        let lines = calls.map(ToolCardFormat.resultLine)
        #expect(lines.filter { $0 == "Asked you · Approved" }.count == 1)
        #expect(lines.filter { $0 == "Asked you · You asked for changes" }.count == 1)
        #expect(lines.filter { $0 == "Asked you · Rejected" }.count == 1)
        #expect(calls.compactMap { $0.raw?.asked?.note } == ["Search homedepot.com only, and look for solid-color stain, not paint."])
    }
}
