import Foundation

/// Mirrors src/services/generateTextStreamService.ts — the NDJSON chat wire
/// protocol shared by the live generate-text-stream and the durable-run
/// reattach stream.

/// Vendor failure relayed mid-stream (`{"t":"err"}` or `{"t":"done","status":"error"}`).
/// `serverMessage` is the frame's code and params, when it carried them.
struct StreamGenerationError: Error {
    /// The code of a reply that streamed whole and could not be stored: its text exists on this screen only.
    static let replyNotSaved = "TURN_REPLY_NOT_SAVED"

    let message: String
    var serverMessage: ServerMessage? = nil
    /// The last event of the run that came before it; nil when none of the run did.
    var seq: Int? = nil

    var isNotSaved: Bool { serverMessage?.code == Self.replyNotSaved }
}

/// The stream ended without a `{"t":"done"}` terminal frame — the connection
/// was cut before the server said whether generation finished. Treated
/// leniently: the caller should try to recover the persisted message (the
/// normal shape of a backgrounded mobile app whose server-side run keeps going).
struct StreamTruncatedError: Error {}

struct StreamMetadata {
    var conversationId: String?
    var messageId: String?
    var responseMessageId: String?
    var aiVendor: String?
    /// Instruction the server actually applied (explicit pick, or the default).
    var instructionId: String?
}

/// What a run paused on an in-graph interrupt() asks the person (the `ai` frame): an
/// Approval step's decision, a flagged tool call's, or a typed reply (ask_user, an old Human
/// check). Every request names the id its answer carries (RunRequest in the web library).
struct AwaitingInput: Equatable {
    enum Kind: String {
        case approval
        case toolApproval = "tool_approval"
        case askUser = "ask_user"
        case humanInput = "human_input"
    }

    /// One argument of a tool call, as the person reads it.
    struct ToolArg: Equatable {
        let key: String
        let value: String
    }

    var kind: Kind = .humanInput
    var requestId: String?
    var prompt: String?
    var runId: String?
    /// An Approval step: its question, the step whose response it shows, its round and cap,
    /// and whether Ask for changes is on offer.
    var question: String?
    var shownName: String?
    /// The shown step's response, exactly as it wrote it.
    var content: String?
    var round: Int?
    var maxRounds: Int?
    var canChange = false
    /// A flagged tool call: the tool, its name in the apps, its exact arguments, and which
    /// call of how many in its round.
    var tool: String?
    var label: String?
    var args: [ToolArg] = []
    var index: Int?
    var count: Int?

    var isDecision: Bool { kind == .approval || kind == .toolApproval }

    /// The longest note the server takes; a longer one counts as Reject.
    static let noteMaxChars = 2000

    init(prompt: String? = nil, runId: String? = nil) {
        self.prompt = prompt
        self.runId = runId
    }

    init(frame v: [String: Any]) {
        kind = Kind(rawValue: v["type"] as? String ?? "") ?? .humanInput
        requestId = v["request_id"] as? String
        prompt = v["prompt"] as? String
        runId = (v["run_id"] as? String) ?? (v["runId"] as? String)
        question = v["question"] as? String
        shownName = v["shown_name"] as? String
        content = v["content"] as? String
        round = v["round"] as? Int
        maxRounds = v["max_rounds"] as? Int
        canChange = v["can_change"] as? Bool ?? false
        tool = v["tool"] as? String
        label = v["label"] as? String
        index = v["index"] as? Int
        count = v["count"] as? Int
        args = Self.toolArgs(v["args"] as? [String: Any] ?? [:])
    }

    /// Known arguments first, in the order a search reads; the reason last.
    static let argOrder = ["query", "include_domains", "exclude_domains", "days", "topic", "search_depth"]

    static func toolArgs(_ args: [String: Any]) -> [ToolArg] {
        func rank(_ key: String) -> Int {
            if key == "purpose" { return 1000 }
            return argOrder.firstIndex(of: key) ?? 500
        }
        return args.compactMap { key, value -> ToolArg? in
            let text: String
            switch value {
            case let s as String: text = s
            case let list as [Any]: text = list.map { "\($0)" }.joined(separator: ", ")
            case is NSNull: return nil
            case let object as [String: Any]:
                let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
                text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            default: text = "\(value)"
            }
            return text.isEmpty ? nil : ToolArg(key: key, value: text)
        }
        .sorted { (rank($0.key), $0.key) < (rank($1.key), $1.key) }
    }

    /// The answer body: a decision (a note with Ask for changes), naming the request.
    func decision(_ decision: String, note: String? = nil) -> [String: String] {
        var body = ["decision": decision]
        if let requestId { body["request_id"] = requestId }
        if decision == "changes", let note = note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
            body["note"] = note
        }
        return body
    }

    /// The answer body for a typed reply, naming the request.
    func reply(_ text: String) -> [String: String] {
        var body = ["reply": text]
        if let requestId { body["request_id"] = requestId }
        return body
    }
}

/// Handlers for the NDJSON frames — one place for the frame vocabulary.
struct StreamCallbacks {
    var onDelta: (String) -> Void
    var onContentReset: () -> Void = {}
    var onStopReason: (String) -> Void = { _ in }
    var onActivity: (ActivityEvent) -> Void = { _ in }      // `ac`: one activity log event
    var onWebSources: ([WebSource]) -> Void = { _ in }      // `ws`
    var onGeneratedAttachments: ([AttachmentRef]) -> Void = { _ in }  // `ga`
    var onAwaitingInput: (AwaitingInput) -> Void = { _ in } // `ai` (HITL)
    /// `run`: the durable run generating this reply, and how long its turn has been going.
    var onRun: (_ runId: String, _ elapsedMs: Int?) -> Void = { _, _ in }
    /// `s` on any frame: the run event it came from, applied. Reattach after it.
    var onSeq: (Int) -> Void = { _ in }
}

enum GenerateTextStreamService {

    /// Parse one NDJSON line and dispatch to [cb]. Returns true when the line
    /// was a terminal `done` frame. Throws on `err` / `done:error` / `[Error: …]`.
    static func processLine(_ line: String, _ cb: StreamCallbacks) throws -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        guard let data = trimmed.data(using: .utf8),
              let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = msg["t"] as? String else {
            // Not JSON. The proxy emits "[Error: <reason>]" as a raw line on
            // failure — surface it rather than appending to the text.
            if trimmed.hasPrefix("[Error:"), trimmed.hasSuffix("]") {
                let reason = String(trimmed.dropFirst(7).dropLast()).trimmingCharacters(in: .whitespaces)
                throw StreamGenerationError(message: reason.isEmpty ? "Stream failed" : reason)
            }
            cb.onDelta(line)   // legacy raw-text format
            return false
        }

        let seq = (msg["s"] as? NSNumber)?.intValue
        switch type {
        case "run":
            if let v = msg["v"] as? String, !v.isEmpty { cb.onRun(v, (msg["ms"] as? NSNumber)?.intValue) }
        case "c":
            if let v = msg["v"] as? String { cb.onDelta(v) }
        case "cr":
            cb.onContentReset()
        case "sr":
            if let v = msg["v"] as? String, !v.isEmpty { cb.onStopReason(v) }
        case "ac":
            if let v = JSONValue.parse(trimmed)?["v"], let event = ActivityEvent(json: v) {
                cb.onActivity(event)
            }
        case "ws":
            if let v = msg["v"], let sources = decode([WebSource].self, from: v), !sources.isEmpty {
                cb.onWebSources(sources)
            }
        case "ga":
            if let arr = msg["v"] as? [[String: Any]] {
                let refs = arr.compactMap(normalizeAttachment).filter { !$0.attachmentId.isEmpty }
                if !refs.isEmpty { cb.onGeneratedAttachments(refs) }
            }
        case "ai":
            if let v = msg["v"] as? [String: Any] {
                cb.onAwaitingInput(AwaitingInput(frame: v))
            }
        case "err":
            throw streamError(ServerMessage(frame: msg, textField: "v"))
        case "done":
            if (msg["status"] as? String) == "cancelled" { cb.onStopReason(StopReasonNote.cancelled) }
            if (msg["status"] as? String) == "error" {
                throw streamError(ServerMessage(frame: msg, textField: "m"), seq: seq)
            }
            if let seq { cb.onSeq(seq) }
            return true
        default:
            break   // heartbeat / unknown — ignored
        }
        if let seq { cb.onSeq(seq) }
        return false
    }

    /// The error an error frame ends the stream with, in the app's wording of its code.
    private static func streamError(_ message: ServerMessage, seq: Int? = nil) -> StreamGenerationError {
        StreamGenerationError(
            message: serverMessageText(message, fallback: L("conversation.response.generationFailedDefault")),
            serverMessage: message,
            seq: seq
        )
    }

    /// Read an NDJSON stream body and dispatch each frame. Throws
    /// `StreamTruncatedError` if the stream closes before a `done` frame. A PAYGO refusal in an
    /// error frame is also remembered (PaygoStore).
    static func readNdjsonStream(_ bytes: URLSession.AsyncBytes, _ cb: StreamCallbacks) async throws {
        let asker = PaygoStore.shared.customerId
        var doneFrameReceived = false
        do {
            for try await line in bytes.lines {
                try Task.checkCancellation()
                if try processLine(line, cb) { doneFrameReceived = true }
            }
        } catch let error as StreamGenerationError {
            PaygoStore.shared.record(error.serverMessage, of: asker)
            throw error
        }
        if !doneFrameReceived { throw StreamTruncatedError() }
    }

    /// A FREE cap (429) or no provider for the plan (503), refused before any stream: the
    /// error says so in the app's wording, and PaygoStore remembers it. Nil for any other body.
    static func paygoRefusal(status: Int, body: Data, of asker: String?) -> APIError? {
        guard status == 429 || status == 503, let message = ServerMessage(body: body), PaygoStore.isRefusal(message) else { return nil }
        PaygoStore.shared.record(message, of: asker)
        return APIError(status: status, message: serverMessageText(message), body: body)
    }

    /// A 401 or 403 refused before any stream. A 403 that names a server message code is the
    /// server refusing this turn, and the error says why in the app's wording; a 401, or a 403
    /// with no code, means the session is over.
    static func authRefusal(status: Int, body: Data) -> Error {
        let error = APIError(status: status, message: serverMessageText(ServerMessage(body: body)), body: body)
        return error.isAuthError ? Auth0Service.AuthError.loginRequired : error
    }

    /// The error of a turn refused before any stream. `opensChat`: the turn is the first of a new chat, which the server
    /// opens before it finds that it has no room for the reply.
    static func refusal(status: Int, body: Data, opensChat: Bool, of asker: String?) -> Error {
        if status == 401 || status == 403 { return authRefusal(status: status, body: body) }
        if status == 422, ModerationRefusal(body: body) == .contentBlocked {
            return APIError(status: status, message: L("moderation.postRefusedByFilter"))
        }
        if let refusal = paygoRefusal(status: status, body: body, of: asker) { return refusal }
        if isLost(status: status, body: body, opensChat: opensChat) { return APIClient.answerLost(status: status) }
        return APIError(status: status, message: serverMessageText(ServerMessage(body: body), fallback: L("errors.ai.generateTextStreamFailed")), body: body)
    }

    /// Whether the server may have the turn all the same.
    private static func isLost(status: Int, body: Data, opensChat: Bool) -> Bool {
        let code = ServerMessage(body: body)?.code
        return RepeatRule.outcome(status: status, code: code) == .unknown || (opensChat && code == RepeatRule.serverBusy)
    }

    /// Normalize the retrieval-server's snake_case artifact shape to AttachmentRef.
    private static func normalizeAttachment(_ a: [String: Any]) -> AttachmentRef {
        AttachmentRef(
            attachmentId: (a["artifact_id"] as? String) ?? (a["attachmentId"] as? String) ?? "",
            s3Key: (a["key"] as? String) ?? (a["s3Key"] as? String),
            mediaType: (a["media_type"] as? String) ?? (a["mediaType"] as? String) ?? "application/octet-stream",
            filename: a["filename"] as? String,
            sizeBytes: (a["size_bytes"] as? NSNumber)?.intValue
        )
    }

    private static func decode<T: Decodable>(_ type: T.Type, from any: Any) -> T? {
        guard let data = try? JSONSerialization.data(withJSONObject: any) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    /// Live generation stream. Reads metadata from response headers, then the body.
    static func generateTextStream(
        token: String,
        request body: GenerateTextStreamRequest,
        onMetadata: ((StreamMetadata) -> Void)? = nil,
        callbacks: StreamCallbacks
    ) async throws {
        try await AppObservability.timeReply(body.aiConfig) { reply in
            var request = URLRequest(url: Endpoints.generateTextStream)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.httpBody = try JSONEncoder().encode(body)
            request.timeoutInterval = 300

            let asker = PaygoStore.shared.customerId
            let opensChat = body.conversationId.isEmpty && body.testRun != true
            // The server knows a repeat by its generationId, and answers it with the reply of the first.
            var repeatsLeft = body.generationId == nil ? 0 : APIClient.defaultRetries
            func waitToRepeat() async throws {
                try await APIClient.transport.wait(pow(2, Double(APIClient.defaultRetries - repeatsLeft)))
                repeatsLeft -= 1
            }
            var answered: (URLSession.AsyncBytes, HTTPURLResponse)?
            while answered == nil {
                let wasOnline = APIClient.transport.isOnline()
                do {
                    let (stream, response) = try await APIClient.session.bytes(for: request)
                    guard let answer = response as? HTTPURLResponse else {
                        throw APIError(status: -1, message: "Invalid response")
                    }
                    if (200..<300).contains(answer.statusCode) {
                        answered = (stream, answer)
                        continue
                    }
                    var refused = Data()
                    for try await byte in stream { refused.append(byte) }
                    if repeatsLeft > 0, isLost(status: answer.statusCode, body: refused, opensChat: opensChat) {
                        try await waitToRepeat()
                        continue
                    }
                    throw refusal(status: answer.statusCode, body: refused, opensChat: opensChat, of: asker)
                } catch let error as URLError where error.code != .cancelled && !APIClient.neverLeft(wasOnline: wasOnline) {
                    guard repeatsLeft > 0 else { throw APIClient.answerLost() }
                    try await waitToRepeat()
                }
            }
            let (bytes, http) = answered!
            PaygoStore.shared.clearRefusal(of: asker)

            onMetadata?(StreamMetadata(
                conversationId: http.value(forHTTPHeaderField: "X-Conversation-Id"),
                messageId: http.value(forHTTPHeaderField: "X-Message-Id"),
                responseMessageId: http.value(forHTTPHeaderField: "X-Response-Message-Id"),
                aiVendor: http.value(forHTTPHeaderField: "X-Ai-Vendor"),
                instructionId: http.value(forHTTPHeaderField: "X-Instruction-Id")
            ))

            var timed = callbacks
            timed.onDelta = { delta in
                reply.firstToken()
                callbacks.onDelta(delta)
            }
            try await readNdjsonStream(bytes, timed)
        }
    }
}
