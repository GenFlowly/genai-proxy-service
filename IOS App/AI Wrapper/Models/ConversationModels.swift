import Foundation

/// Mirrors component-library ConversationWidget/conversation.models.ts + attachment.models.ts.

/// What a source without a page points at, so the app can open it instead: a note, a
/// conversation (at the reply the hit came from), an email or an attachment.
struct SourceRef: Codable, Equatable, Hashable {
    /// conversation | note | email | attachment
    var type: String
    var key: String
    var messageId: String?
    var page: Int?

    init(type: String, key: String, messageId: String? = nil, page: Int? = nil) {
        self.type = type
        self.key = key
        self.messageId = messageId
        self.page = page
    }

    init?(json: JSONValue?) {
        guard let json, let type = json["type"]?.string, let key = json["key"]?.string, !key.isEmpty else { return nil }
        self.type = type
        self.key = key
        messageId = json["messageId"]?.string
        page = json["page"]?.int
    }

    private enum CodingKeys: String, CodingKey { case type, key, messageId, page }

    /// Lenient, so one odd entry never costs the reply its whole source list.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = (try? c.decode(String.self, forKey: .type)) ?? ""
        key = (try? c.decode(String.self, forKey: .key)) ?? ""
        messageId = try? c.decodeIfPresent(String.self, forKey: .messageId)
        page = try? c.decodeIfPresent(Int.self, forKey: .page)
    }
}

/// A source backing an inline `[n]` citation marker in the response.
struct WebSource: Codable, Equatable, Hashable {
    var index: Int
    var title: String
    var url: String
    /// The site's icon URL, when the search provider returned one.
    var favicon: String?
    /// Publish date as the provider sent it; a calendar date.
    var publishedDate: String?
    /// "web" (or none): a page at `url`. "knowledge": the customer's own note, conversation or
    /// email, with no page (see `ref`). "attachment": a file of the conversation.
    /// "training": the model cited its own knowledge; a reference for a title and no page.
    var origin: String?
    /// What a source without a page opens.
    var ref: SourceRef?

    init(index: Int, title: String, url: String, favicon: String? = nil, publishedDate: String? = nil,
         origin: String? = nil, ref: SourceRef? = nil) {
        self.index = index
        self.title = title
        self.url = url
        self.favicon = favicon
        self.publishedDate = publishedDate
        self.origin = origin
        self.ref = ref
    }

    init?(json: JSONValue) {
        guard let index = json["index"]?.int else { return nil }
        self.index = index
        title = json["title"]?.string ?? ""
        url = json["url"]?.string ?? ""
        favicon = json["favicon"]?.string
        publishedDate = json["published_date"]?.string
        origin = json["origin"]?.string
        ref = SourceRef(json: json["ref"])
    }

    /// A citation from the model's own knowledge, which has no page to open.
    var isTraining: Bool { origin == "training" }
}

/// Reference to a file in the attachments bucket (uploaded image/PDF or generated artifact).
struct AttachmentRef: Codable, Equatable, Hashable {
    var attachmentId: String
    var s3Key: String?
    var mediaType: String?
    var filename: String?
    var sizeBytes: Int?

    var isPDF: Bool { mediaType == AttachmentRef.pdfMediaType }

    static let pdfMediaType = "application/pdf"
    static let unknownMediaType = "application/octet-stream"
    static let maxPerMessage = 10
    static let maxPDFsPerMessage = 5
    static let maxPDFBytes = 10 * 1024 * 1024
}

struct CreateAttachmentUploadResponse: Codable {
    var attachmentId: String
    var s3Key: String
    var mediaType: String
    var uploadUrl: String
}

struct GetAttachmentUrlResponse: Codable {
    var attachmentId: String
    var url: String
}

/// One fact the memory pipeline learned from an exchange.
struct LearnedFact: Codable, Equatable, Hashable, Identifiable {
    var memoryId: String
    var text: String
    /// CORE or EPISODIC; absent on facts learned before kinds were sent.
    var kind: String? = nil
    /// The extraction run that learned it, for "How it was inferred".
    var runId: String? = nil
    var id: String { memoryId }
}

/// What the footer knows about a message's learned facts (web: undefined / null / array).
enum LearnedFactsState: Equatable {
    /// Generated this session — extraction runs async, so the UI polls.
    case fresh
    /// Loaded from history and the outcome isn't known.
    case unknown
    case known([LearnedFact])
}

struct TodoItem: Equatable {
    var content: String
    var status: String   // pending | in_progress | completed
}

/// Display identity of the user who sent a prompt (matters in shared conversations).
struct MessageSender: Codable, Equatable {
    var customerId: String
    var name: String?
    var picture: String?
}

/// Represents a single AI model's response.
struct Message: Identifiable, Equatable {
    var aiVendor: AIVendor
    var text: String
    var messageId: String
    var previousMessageId: String?
    var isLoading: Bool = false
    /// The turn's activity log (the `ac` frames, and as persisted), in stream order.
    var activity: [ActivityEvent] = []
    var stopReason: String?
    var webSources: [WebSource]?
    var generatedAttachments: [AttachmentRef]?
    /// How this response failed: the `err`/`done:error` frame live, or the saved reply's error on reload.
    var error: String?
    var inputTokens: Int?
    var outputTokens: Int?
    var totalTokens: Int?
    var tokensReadFromCache: Int?
    var costUsd: Double?
    /// The reply split by model when it ran on more than one; the totals above stay the whole turn's.
    var usageByModel: [ModelUsageShare]?
    var model: String?
    var learnedFacts: LearnedFactsState = .fresh
    /// The server's clock for the turn when this client (re)joined its run. Not persisted.
    var runClock: RunClock?

    var id: String { messageId }

    var hasOwnUsage: Bool {
        inputTokens != nil || outputTokens != nil || totalTokens != nil || tokensReadFromCache != nil || costUsd != nil
    }

    /// Placeholder ids assigned client-side before the backend echoes the real one.
    var hasRealId: Bool { !messageId.hasPrefix("resp-") && !messageId.hasPrefix("error-") }
}

/// One model's share of a reply that also ran on other models (a helper, a For each vendor, a
/// step with its own model): its tokens and what they cost at that model's rates (null unpriced).
struct ModelUsageShare: Codable, Equatable {
    var aiVendor: String
    var model: String
    var inputTokens: Int?
    var outputTokens: Int?
    var tokensReadFromCache: Int?
    var costUsd: Double?

    init(aiVendor: String, model: String, inputTokens: Int? = nil, outputTokens: Int? = nil, tokensReadFromCache: Int? = nil, costUsd: Double? = nil) {
        self.aiVendor = aiVendor
        self.model = model
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.tokensReadFromCache = tokensReadFromCache
        self.costUsd = costUsd
    }

    init?(json: JSONValue) {
        guard let vendor = json["aiVendor"]?.string, let model = json["model"]?.string else { return nil }
        self.init(
            aiVendor: vendor,
            model: model,
            inputTokens: json["inputTokens"]?.int,
            outputTokens: json["outputTokens"]?.int,
            tokensReadFromCache: json["tokensReadFromCache"]?.int,
            costUsd: json["costUsd"]?.double
        )
    }
}

/// How long a reply's turn had been going ([at], the activity log's ms) at [receivedAt].
/// Lets the thinking timer start at the right time after a reconnect.
struct RunClock: Equatable {
    var at: Int
    var receivedAt: Date

    /// The turn's elapsed ms now, on the server's clock.
    func now(_ date: Date = Date()) -> Int { at + Int(date.timeIntervalSince(receivedAt) * 1000) }
}

enum BlockStatus: String {
    case draft
    case resolved
}

/// A conversation block: the user's prompt plus the AI-generated responses.
struct ConversationBlock: Identifiable, Equatable {
    var conversationBlockId: String
    var prompt: String
    var attachments: [AttachmentRef] = []
    var responseMessages: [Message]
    var isLoading: Bool
    var status: BlockStatus
    /// When the prompt was sent (client on send; server's promptCreatedAt on load).
    var sentAt: Date?
    var sender: MessageSender?
    /// The prompt's message id on a loaded turn.
    var promptMessageId: String?

    var id: String { conversationBlockId }

    /// What names the turn on every page and in the outline: its prompt's message id, which a turn
    /// sent from this screen carries on its replies. Nil until the server has named it.
    var turnId: String? { promptMessageId ?? responseMessages.lazy.compactMap(\.previousMessageId).first }

    /// A refusal has no text and no error but must still render: its stop reason is the
    /// only thing explaining the empty answer.
    var visibleMessages: [Message] {
        responseMessages.filter { !$0.text.isEmpty || $0.isLoading || $0.error != nil || $0.stopReason != nil }
    }

    /// Every vendor that answered, in the order they first did.
    var vendors: [String] {
        var seen = Set<String>()
        return visibleMessages.map(\.aiVendor.rawValue).filter { seen.insert($0).inserted }
    }
}

enum ConversationRole: String, Codable {
    case owner = "OWNER"
    case edit = "EDIT"
    case view = "VIEW"
}

/// Where a conversation lives: Chat, or the Mac app's Build page.
enum ConversationSpace: String, Codable {
    case chat
    case build
}

/// Parses server timestamps: every backend time is UTC, some without a zone suffix
/// (timeUtils.parseServerDate).
enum ServerDate {
    private static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let plain = ISO8601DateFormatter()

    static func parse(_ raw: String?) -> Date? {
        guard var s = raw?.trimmingCharacters(in: .whitespaces), !s.isEmpty else { return nil }
        s = s.replacingOccurrences(of: " ", with: "T")
        let hasZone = s.range(of: "(Z|[+-]\\d{2}:?\\d{2})$", options: [.regularExpression, .caseInsensitive]) != nil
        if !hasZone { s += "Z" }
        // Nanosecond timestamps: ISO8601DateFormatter only reads up to milliseconds.
        if let dot = s.firstIndex(of: "."), let end = s[dot...].firstIndex(where: { !$0.isNumber && $0 != "." }) {
            let fraction = s[s.index(after: dot)..<end]
            if fraction.count > 3 { s = String(s[..<s.index(dot, offsetBy: 4)]) + s[end...] }
        }
        return fractional.date(from: s) ?? plain.date(from: s)
    }

    /// "Oct 31, 2026, 08:43 PM" (formatServerDateTime).
    static func dateTime(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US")
        formatter.dateFormat = "MMM d, yyyy, hh:mm a"
        return formatter.string(from: date)
    }

    /// "08:43 PM" (formatServerTime).
    static func time(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US")
        formatter.dateFormat = "hh:mm a"
        return formatter.string(from: date)
    }

    /// "Oct 31, 2026" (formatServerDateOnly).
    static func dateOnly(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US")
        formatter.dateFormat = "MMM d, yyyy"
        return formatter.string(from: date)
    }
}
