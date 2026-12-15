import Foundation

/// The agent activity log (contract v2): the retrieval server's `activity` events for
/// one turn, in stream order. Streamed live as `ac` frames and persisted with the
/// message; everything the activity panel shows comes from it. Mirrors
/// retrieval-server/activity/schema.py and the component library's activity.models.ts;
/// the test bundle's ActivityFixtures are copies of the shared golden logs.
enum ActivityContract {
    static let version = 2
}

enum ActivityEventType: String {
    case turnStart = "turn.start"
    case stepStart = "step.start"
    /// An llm step's model call started: the prompt it sent and where each part came from.
    case stepPrompt = "step.prompt"
    /// What a running llm step has written so far (live only).
    case stepText = "step.text"
    case stepProgress = "step.progress"
    /// A streaming llm step began writing a tool call: its text so far was a preamble.
    case stepCalling = "step.calling"
    /// A streaming llm step has written more text than a tool-call preamble runs to, and no
    /// tool call: it is writing the answer, unless a `step.calling` still follows.
    case stepWriting = "step.writing"
    case stepCall = "step.call"
    case stepEnd = "step.end"
    /// One finished branch of a For each step.
    case stepBranch = "step.branch"
    /// A For each step's renumbering of one branch's source indices.
    case stepSources = "step.sources"
    /// A Route step chose its path.
    case stepRoute = "step.route"
    case turnEnd = "turn.end"
}

/// A citable source with the site icon and publish date when the tool had them.
struct ActivitySource: Equatable {
    var index: Int
    var title: String
    var url: String
    var favicon: String?
    /// As the provider sent it (RFC 1123 or ISO); a calendar date, shown in UTC.
    var publishedDate: String?
    /// "training": cited from the model's own knowledge, with no page.
    var origin: String?

    init?(json: JSONValue) {
        guard let index = json["index"]?.int else { return nil }
        self.index = index
        title = json["title"]?.string ?? ""
        url = json["url"]?.string ?? ""
        favicon = json["favicon"]?.string
        publishedDate = json["published_date"]?.string
        origin = json["origin"]?.string
    }

    var isTraining: Bool { origin == "training" }
}

/// One field of a step's declared output (the node's output contract in the agent maker).
struct ActivityOutputField: Equatable {
    var key: String
    var label: String?
    /// text | number | list | choice
    var type: String?
    var choices: [String]?
    var fields: [ActivityOutputField]?

    init?(json: JSONValue) {
        guard let key = json["key"]?.string else { return nil }
        self.key = key
        label = json["label"]?.string
        type = json["type"]?.string
        choices = json["choices"]?.array?.compactMap(\.string)
        fields = json["fields"]?.array?.compactMap(ActivityOutputField.init(json:))
    }
}

/// Where one part of a step's prompt came from.
struct ActivityPromptInput: Equatable {
    var key: String
    /// question | item | step | memory | history
    var from: String
    /// The step that wrote it, when `from` is "step".
    var node: String?
    var name: String?

    init?(json: JSONValue) {
        guard let key = json["key"]?.string, let from = json["from"]?.string else { return nil }
        self.key = key
        self.from = from
        node = json["node"]?.string
        name = json["name"]?.string
    }

    init(key: String, from: String, node: String? = nil, name: String? = nil) {
        self.key = key
        self.from = from
        self.node = node
        self.name = name
    }
}

/// A step the agent can run, as turn.start lists them in the order the graph reaches them.
struct ActivityPlannedStep: Equatable {
    var node: String
    var name: String
    var kind: String
}

/// The value a step routed by, and the step (or "End") the run went on to.
struct ActivityRoute: Equatable {
    var key: String?
    var value: String
    var to: String
}

/// What a tool call is about and why the agent made it, from its arguments.
struct ActivityCallArguments: Equatable {
    var mainArgument: String?
    var purpose: String?

    init(json: JSONValue?) {
        func text(_ key: String) -> String? {
            guard let value = json?[key]?.string?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
            return value
        }
        mainArgument = text("query") ?? text("prompt") ?? text("path") ?? text("title") ?? text("filename")
        purpose = text("purpose")
    }
}

/// A tool call as the model requested it.
struct ActivityToolRequest: Equatable {
    var id: String
    var name: String
    var arguments: ActivityCallArguments
    var args: JSONValue?

    init?(json: JSONValue) {
        guard let name = json["name"]?.string else { return nil }
        id = json["id"]?.string ?? ""
        self.name = name
        arguments = ActivityCallArguments(json: json["args"])
        args = json["args"]
    }
}

/// One executed tool call: what ran, how the budget treated it, what came back.
struct ActivityToolCall: Equatable {
    var id: String?
    var seq: Int?
    var name: String
    var arguments: ActivityCallArguments
    /// run | note | skip | exhausted
    var mode: String
    var durationMs: Int?
    var resultCount: Int?
    var resultExcerpt: String?
    var sources: [ActivitySource]
    var error: String?
    var hasDetails: Bool
    /// The call's arguments as the model wrote them.
    var args: JSONValue?
    /// Author-only extras, e.g. a subagent's own trace.
    var details: JSONValue?
    /// Files the call made (a document's filename).
    var artifacts: [JSONValue]
    /// The call waited for the person's answer first; only an approved one ran.
    var asked: ActivityToolAsked?

    init?(json: JSONValue) {
        guard let name = json["name"]?.string, let mode = json["mode"]?.string else { return nil }
        id = json["id"]?.string
        seq = json["seq"]?.int
        self.name = name
        arguments = ActivityCallArguments(json: json["args"])
        args = json["args"]
        details = json["details"]
        artifacts = json["artifacts"]?.array ?? []
        self.mode = mode
        durationMs = json["duration_ms"]?.int
        resultCount = json["result_count"]?.int
        resultExcerpt = json["result_excerpt"]?.string
        sources = json["sources"]?.array?.compactMap(ActivitySource.init(json:)) ?? []
        error = json["error"]?.string
        hasDetails = !(json["details"]?.pairs ?? []).isEmpty
        if let decision = json["asked"]?["decision"]?.string {
            asked = ActivityToolAsked(decision: decision, note: json["asked"]?["note"]?.string)
        }
    }
}

/// What the person answered a call to a tool flagged "Ask before using":
/// approve | changes | reject | no_reply, and the note sent with Ask for changes.
struct ActivityToolAsked: Equatable {
    var decision: String
    var note: String?

    var declined: Bool { decision != "approve" }
}

struct ActivityEvent: Equatable {
    var type: ActivityEventType
    /// Milliseconds since the turn started; nil for history converted from the old format.
    var at: Int?
    var id: String?
    var kind: String?
    var node: String?
    var name: String?
    var durationMs: Int?
    var interrupted = false
    /// Where a flow step ran this step: a For each or Parallel branch, or a Loop pass.
    var forEach: String?
    var parallel: String?
    var branch: Int?
    var label: String?
    var loop: String?
    var pass: Int?
    var passes: Int?
    /// step.start: the node's type as the agent maker stores it, its declared output
    /// fields, and the state key it writes its response to.
    var nodeType: String?
    var fields: [ActivityOutputField]?
    var saves: String?
    /// step.prompt: the prompt's first characters (author only), its whole length, its sources
    /// and the earlier conversation messages sent before it.
    var prompt: String?
    var chars: Int?
    var inputs: [ActivityPromptInput]?
    var history: Int?
    /// step.text: what a running step has written so far.
    var text: String?
    /// turn.start: the steps the run may reach.
    var plannedSteps: [ActivityPlannedStep]?
    /// step.route: the path's id and the step it goes to.
    var path: String?
    var to: String?
    var toName: String?
    /// step.sources: the run's index for each index a For each branch reported.
    var renumber: [String: Int]?
    /// memory
    var countsCore: Int?
    var countsRecalled: Int?
    /// memory; present only for the turn's author
    var memoriesCore: [String]?
    var memoriesRecalled: [String]?
    /// llm
    var outcome: String?
    var firstTokenMs: Int?
    var reasoning: String?
    var toolCalls: [ActivityToolRequest]?
    var summary: String?
    /// llm; present only for the turn's author
    var developerPrompt: String?
    var developerResponse: String?
    /// The output's whole length when `developerResponse` is cut.
    var developerResponseChars: Int?
    /// llm, a step that calls tools; approval: its 1-based round and the round cap.
    var round: Int?
    var maxRounds: Int?
    /// approval: what the person was asked, whose response they read, their note, and the
    /// step a change went back to.
    var question: String?
    var shown: String?
    var note: String?
    var sentBack: String?
    /// llm, a step that routes by a value.
    var route: ActivityRoute?
    /// tools
    var calls: [ActivityToolCall]?
    var budgetUsed: Int?
    var budgetMax: Int?
    var todos: [TodoItem]?
    /// step.call
    var call: ActivityToolCall?
    /// turn.end: completed | error, and the source indices the answer cites.
    var turnOutcome: String?
    var cited: [Int]?
    /// step.end: why the step failed, in the app's wording.
    var error: String?

    /// nil for anything that is not a v2 activity event.
    init?(json: JSONValue) {
        guard json["v"]?.int == ActivityContract.version,
              let rawType = json["type"]?.string,
              let type = ActivityEventType(rawValue: rawType) else { return nil }
        self.type = type
        at = json["at"]?.int
        id = json["id"]?.string
        kind = json["kind"]?.string
        node = json["node"]?.string
        name = json["name"]?.string
        durationMs = json["duration_ms"]?.int
        interrupted = json["interrupted"]?.boolean ?? false
        if let counts = json["counts"] {
            countsCore = counts["core"]?.int ?? 0
            countsRecalled = counts["recalled"]?.int ?? 0
        }
        if let memories = json["memories"] {
            memoriesCore = memories["core"]?.array?.compactMap(\.string) ?? []
            memoriesRecalled = memories["recalled"]?.array?.compactMap(\.string) ?? []
        }
        firstTokenMs = json["first_token_ms"]?.int
        reasoning = json["reasoning"]?.string
        toolCalls = json["tool_calls"]?.array?.compactMap(ActivityToolRequest.init(json:))
        summary = json["summary"]?.string
        developerPrompt = json["developer"]?["prompt_excerpt"]?.string
        developerResponse = json["developer"]?["response_excerpt"]?.string
        developerResponseChars = json["developer"]?["response_chars"]?.int
        round = json["round"]?.int
        maxRounds = json["maxRounds"]?.int
        question = json["question"]?.string
        shown = json["shown"]?.string
        note = json["note"]?.string
        sentBack = json["sent_back"]?.string
        if let route = json["route"], let value = route["value"]?.string, let to = route["to"]?.string {
            self.route = ActivityRoute(key: route["key"]?.string, value: value, to: to)
        }
        forEach = json["forEach"]?.string
        parallel = json["parallel"]?.string
        branch = json["branch"]?.int
        label = json["label"]?.string
        loop = json["loop"]?.string
        pass = json["pass"]?.int
        passes = json["passes"]?.int
        nodeType = json["node_type"]?.string
        fields = json["fields"]?.array?.compactMap(ActivityOutputField.init(json:))
        saves = json["saves"]?.string
        prompt = json["prompt"]?.string
        chars = json["chars"]?.int
        inputs = json["inputs"]?.array?.compactMap(ActivityPromptInput.init(json:))
        history = json["history"]?.int
        text = json["text"]?.string
        plannedSteps = json["steps"]?.array?.compactMap { step in
            guard let node = step["node"]?.string else { return nil }
            return ActivityPlannedStep(node: node, name: step["name"]?.string ?? node, kind: step["kind"]?.string ?? "llm")
        }
        path = json["path"]?.string
        to = json["to"]?.string
        toName = json["to_name"]?.string
        renumber = json["renumber"]?.pairs.map { pairs in
            Dictionary(pairs.compactMap { key, value in value.int.map { (key, $0) } }, uniquingKeysWith: { first, _ in first })
        }
        calls = json["calls"]?.array?.compactMap(ActivityToolCall.init(json:))
        budgetUsed = json["budget"]?["used"]?.int
        budgetMax = json["budget"]?["max"]?.int
        todos = json["todos"]?.array?.compactMap { item in
            guard let content = item["content"]?.string else { return nil }
            return TodoItem(content: content, status: item["status"]?.string ?? "pending")
        }
        call = json["call"].flatMap(ActivityToolCall.init(json:))
        if type == .turnEnd {
            turnOutcome = json["outcome"]?.string
        } else {
            outcome = json["outcome"]?.string
        }
        cited = json["cited"]?.array?.compactMap(\.int)
        error = json["error"]?.string.map { _ in serverMessageText(ServerMessage(activity: json)) }
    }
}
