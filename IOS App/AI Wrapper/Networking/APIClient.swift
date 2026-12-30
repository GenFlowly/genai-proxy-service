import Foundation

enum HttpMethod: String {
    case get = "GET"
    case post = "POST"
    case put = "PUT"
    case patch = "PATCH"
    case delete = "DELETE"
}

struct APIError: Error, LocalizedError {
    static let answerLostCode = "ANSWER_LOST"
    /// The status of a call that got no answer.
    static let noAnswer = 0

    let status: Int
    let message: String
    /// The error response's body, for callers that read a machine-readable code from it.
    var body: Data? = nil
    /// An earlier try of the same change ended without a word on it: this answer is about the last one only.
    var followsUnknown = false

    var errorDescription: String? { message }
    /// The server message code that the body names.
    var code: String? { body.flatMap(ServerMessage.init(body:))?.code }
    /// The session is over: a 401, or a 403 whose body names no server message code. A 403 that
    /// does is the server refusing this one request (a conversation the person can't write to).
    var isAuthError: Bool {
        status == 401 || (status == 403 && (code ?? "").isEmpty)
    }

    /// `response.statusText`: the system's words for the status, nothing of the answer.
    var statusText: String {
        HTTPURLResponse.localizedString(forStatusCode: status).capitalized(with: Locale(identifier: "en_US"))
    }
}

/// Mirrors genai-react-app/src/utils/apiUtils.ts (fetchWithRetry): exponential
/// backoff on 429/5xx and network errors, for the calls that RepeatRule lets through.
enum APIClient {
    static let defaultRetries = 3
    static let retryOnStatuses: Set<Int> = [429, 500, 502, 503, 504]
    /// Answers that a try within seconds won't change: a search that failed, or that has no index yet. The person asks again.
    static let askedOnceCodes: Set<String> = ["SEARCH_UNAVAILABLE"]
    static let browserFetchTimeout: TimeInterval = 300

    /// API responses hold account data, and the app caches what it needs in `CacheStore`, which
    /// logout clears. URLSession's own cache would keep a second copy on disk, and a response
    /// finishing during logout could land there after the wipe.
    static var session: URLSession { transport.session }

    /// What requests go out through. A test gives a call one of its own, which the tasks started in it keep.
    struct Transport {
        var session: URLSession
        /// Between two tries of a call.
        var wait: @MainActor (_ seconds: TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }
        var isOnline: @MainActor () -> Bool = { ReconnectGate.shared.isOnline }
        var changes = ChangeOrder()
    }

    @TaskLocal static var transport = Transport(session: ownSession)

    private static let ownSession: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        #if DEBUG
        // `--mock-backend`: every request is answered inside the app, from Debug fixtures.
        if DebugBackend.isEnabled { configuration.protocolClasses = [DebugBackend.self] }
        #endif
        return URLSession(configuration: configuration)
    }()

    /// `safeToRepeat` names a change's entry on the list of those that may be sent again after any failure. Nothing is sent
    /// over a newer change of what `change` names: a `ChangeReplaced`. One of somebody's access or of a key waits for the
    /// older ones. `repeatBody` is sent instead of `body` from the second try on.
    static func request(
        _ url: URL,
        method: HttpMethod = .get,
        token: String? = nil,
        body: (some Encodable)? = Optional<Int>.none,
        repeatBody: (some Encodable)? = Optional<Int>.none,
        retries: Int = defaultRetries,
        safeToRepeat: RepeatRule.SafeChange? = nil,
        change: Change? = nil
    ) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: url)
        request.httpMethod = method.rawValue
        // URLSession's default 60s would abort calls a browser waits out: an encoded note save
        // can run for minutes, and its autosave retry would then repeat that work forever.
        request.timeoutInterval = browserFetchTimeout
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.httpBody = try JSONEncoder().encode(body)
        }
        let repeatBody = try repeatBody.map { try JSONEncoder().encode($0) }

        let mayRepeat = method == .get || safeToRepeat != nil
        var attempt = 0
        var followsUnknown = false
        while true {
            if attempt > 0, let repeatBody { request.httpBody = repeatBody }
            let call = try await change?.goesOut()
            let wasOnline = transport.isOnline()
            do {
                let (data, response) = try await session.data(for: request)
                guard let http = response as? HTTPURLResponse else {
                    throw APIError(status: -1, message: "Invalid response")
                }
                if (200..<300).contains(http.statusCode) {
                    change?.end(call, isDone: true)
                    try await change?.isMade()
                    return (data, http)
                }
                let refusal = ServerMessage(body: data)
                let outcome = RepeatRule.outcome(status: http.statusCode, code: refusal?.code)
                // A gateway's answer says nothing of the server behind it, which is done once it answers a 500 itself.
                change?.end(call, isDone: outcome != .unknown || http.statusCode == 500)
                if !mayRepeat, outcome == .unknown { throw answerLost(status: http.statusCode) }
                // A FREE cap or no provider for the plan: a retry within seconds can't change it.
                if mayRepeat || outcome == .nothingDone, retryOnStatuses.contains(http.statusCode), attempt < retries, !PaygoStore.isRefusal(refusal),
                   !askedOnceCodes.contains(refusal?.code ?? "") {
                    try await transport.wait(pow(2, Double(attempt)))
                    attempt += 1
                    followsUnknown = followsUnknown || outcome == .unknown
                    continue
                }
                var failed = failure(status: http.statusCode, body: data, isAboutKeys: Endpoints.isAboutKeys(url))
                failed.followsUnknown = followsUnknown
                throw failed
            } catch let error where error is APIError || error.isReplaced || error is MayBeUndone {
                throw error
            } catch is CancellationError {
                throw CancellationError()
            } catch let error as URLError where error.code == .cancelled {
                change?.end(call, isDone: false)
                throw CancellationError()
            } catch {
                let left = !neverLeft(wasOnline: wasOnline)
                change?.end(call, isDone: !left)
                followsUnknown = followsUnknown || left
                guard mayRepeat || !left else { throw answerLost() }
                if attempt < retries {
                    try await transport.wait(pow(2, Double(attempt)))
                    attempt += 1
                    continue
                }
                throw error
            }
        }
    }

    /// Whether a call that got no answer can't have reached the server: the device had no network before it, nor has it now.
    static func neverLeft(wasOnline: Bool) -> Bool { !wasOnline && !transport.isOnline() }

    /// The error of a change that nobody knows the outcome of: no answer came, or one that doesn't tell. Has what the app
    /// shows asked for again, once the server can be reached.
    static func answerLost(status: Int = APIError.noAnswer) -> APIError {
        Task {
            await ReconnectGate.shared.waitUntilOpen()
            NotificationCenter.default.post(name: .changeUnconfirmed, object: nil)
        }
        let text = L("errors.answerLost")
        let body = try? JSONEncoder().encode(["code": APIError.answerLostCode, "error": text])
        return APIError(status: status, message: text, body: body)
    }

    /// A failed response: the server's message for a person, or the status. The body is kept for
    /// callers that read a code from it, and never becomes text, which toasts and telemetry show. Of an answer about keys
    /// only `ServerMessage.withoutKeys` is left.
    static func failure(status: Int, body: Data, isAboutKeys: Bool = false) -> APIError {
        if isAboutKeys {
            let message = ServerMessage(body: body)?.withoutKeys
            return APIError(status: status, message: message?.textAboutKeys() ?? "Request failed: \(status)", body: message.flatMap { try? JSONEncoder().encode($0) })
        }
        let shown = serverMessageText(ServerMessage(body: body))
        return APIError(status: status, message: shown.isEmpty ? "Request failed: \(status)" : shown, body: body)
    }

    static func requestJSON<T: Decodable>(
        _ url: URL,
        method: HttpMethod = .get,
        token: String? = nil,
        body: (some Encodable)? = Optional<Int>.none,
        repeatBody: (some Encodable)? = Optional<Int>.none,
        safeToRepeat: RepeatRule.SafeChange? = nil,
        change: Change? = nil,
        as type: T.Type
    ) async throws -> T {
        let (data, _) = try await request(url, method: method, token: token, body: body, repeatBody: repeatBody, safeToRepeat: safeToRepeat, change: change)
        return try JSONDecoder().decode(T.self, from: data)
    }
}
