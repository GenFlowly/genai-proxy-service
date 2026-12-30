import Foundation

/// A message the server wrote for a person: its English text (`error`), the code the app
/// translates it by, the code's params, and `detail` — text the server didn't write (a vendor's
/// or an exception's), shown after it as is. Mirrors genai-react-app/src/utils/serverMessage.ts.
nonisolated struct ServerMessage: Codable, Equatable {
    var error: String?
    var code: String?
    var params: [String: String]?
    var detail: String?

    init(error: String? = nil, code: String? = nil, params: [String: String]? = nil, detail: String? = nil) {
        self.error = error
        self.code = code
        self.params = params
        self.detail = detail
    }

    /// The message in a failed response's JSON body, if it has one.
    init?(body: Data) {
        guard let decoded = try? JSONDecoder().decode(ServerMessage.self, from: body),
              decoded.error != nil || decoded.code != nil else { return nil }
        self = decoded
    }

    /// The message a result body carries next to `ok: false` (a tool test call, a connector
    /// preview or discovery).
    @MainActor init(json: JSONValue) {
        self.init(
            error: json["error"]?.string,
            code: json["code"]?.string,
            params: Self.strings(json["params"]),
            detail: json["detail"]?.string
        )
    }

    /// The message a failed step or branch of the activity log carries: `error` holds the
    /// English, `error_code`, `error_params` and `error_detail` the code, params and detail.
    @MainActor init(activity json: JSONValue) {
        self.init(
            error: json["error"]?.string,
            code: json["error_code"]?.string,
            params: Self.strings(json["error_params"]),
            detail: json["error_detail"]?.string
        )
    }

    /// What may be kept of an answer about keys. A key can be in any of its texts, also in one that should be a code or a name:
    /// a real one is longer than `longestName`.
    var withoutKeys: ServerMessage {
        ServerMessage(
            code: code.flatMap { $0.wholeMatch(of: /[A-Z_]+/) == nil ? nil : $0 },
            params: params?.filter { Self.paramsBesideKeys.contains($0.key) && $0.value.count <= Self.longestName }
        )
    }

    private static let paramsBesideKeys: Set<String> = ["vendor", "model", "name"]
    private static let longestName = 30

    /// The app's own wording of the code, on a page about keys. Nil when the app doesn't know the code, or misses a value in
    /// its text. `typed` has values from the page itself, which count more than the answer's.
    func textAboutKeys(typed: [String: String] = [:]) -> String? {
        let text = serverMessageText(ServerMessage(code: code, params: (withoutKeys.params ?? [:]).merging(typed) { _, typed in typed }))
        return text.isEmpty || text.contains("{{") ? nil : text
    }

    @MainActor private static func strings(_ object: JSONValue?) -> [String: String]? {
        object?.pairs.map { pairs in
            Dictionary(pairs.compactMap { key, value in value.string.map { (key, $0) } }, uniquingKeysWith: { first, _ in first })
        }
    }

    /// The message an NDJSON stream frame carries: `textField` holds the English, `c`, `p` and
    /// `d` the code, params and detail.
    init(frame: [String: Any], textField: String) {
        self.init(
            error: frame[textField] as? String,
            code: frame["c"] as? String,
            params: (frame["p"] as? [String: Any])?.compactMapValues { $0 as? String },
            detail: frame["d"] as? String
        )
    }
}

/// The text to show for a server message: the app's own wording of its code
/// (`serverMessages.<CODE>`) with the params filled in and the detail after it, or the server's
/// English when this app doesn't know the code. `fallback` covers a message with neither.
nonisolated func serverMessageText(_ message: ServerMessage?, fallback: String = "") -> String {
    if let code = message?.code {
        let key = "serverMessages.\(code)"
        let text = L(key, LocalTime.params(message?.params ?? [:]).mapValues { $0 as CustomStringConvertible })
        if text != key {
            if let detail = message?.detail, !detail.isEmpty { return "\(text): \(detail)" }
            return text
        }
    }
    if let english = message?.error, !english.isEmpty { return english }
    return fallback
}

/// UTC instants shown in the person's time zone (serverMessage.ts localTime): the time alone when
/// it falls on today's local date ("4:00 PM"), else the date and time ("Jan 1, 4:00 PM").
nonisolated enum LocalTime {
    /// Params that carry a UTC instant (ISO-8601).
    static let instantParams = ["resetsAt", "replacedAt"]

    static func params(_ params: [String: String]) -> [String: String] {
        var local = params
        for name in instantParams {
            if let value = params[name] { local[name] = text(value) }
        }
        return local
    }

    /// `raw` in local time; text that is no time comes back as is.
    static func text(_ raw: String, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let date = parse(raw) else { return raw }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US")
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = calendar.isDate(date, inSameDayAs: now) ? "h:mm a" : "MMM d, h:mm a"
        return formatter.string(from: date)
    }

    /// A server time: UTC, with or without a zone suffix or fractional seconds.
    static func parse(_ raw: String) -> Date? {
        var value = raw.trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty else { return nil }
        if value.range(of: "(Z|[+-]\\d{2}:?\\d{2})$", options: [.regularExpression, .caseInsensitive]) == nil { value += "Z" }
        // ISO8601DateFormatter reads at most milliseconds.
        if let dot = value.firstIndex(of: "."), let end = value[dot...].firstIndex(where: { !$0.isNumber && $0 != "." }),
           value.distance(from: dot, to: end) > 4 {
            value = String(value[..<value.index(dot, offsetBy: 4)]) + value[end...]
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: value) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: value)
    }
}
