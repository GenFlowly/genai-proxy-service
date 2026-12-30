import Foundation

/// What the views of one turn show of the chat around it. The page takes it from the store for every turn, and a turn is
/// evaluated again only when its own changes. So nothing inside a turn observes the store (`ConversationStore` publishes
/// with every step of a running reply, and one evaluation of every loaded turn takes longer than many frames).
struct TurnState: Equatable {
    /// A run waiting on the person.
    struct Request: Equatable {
        let messageId: String
        let request: AwaitingInput
        /// The model that asks, when the turn has replies of several.
        let source: String?
    }

    var conversationId = ""
    var role = ConversationRole.owner
    var isLast = false
    /// The last turn with responses.
    var isLastWithResponses = false
    var vendorSelection: [String] = []
    var selectedResponse: String?
    /// What the runs of this turn's replies ask, by message id.
    var requests: [String: AwaitingInput] = [:]
    /// The request that takes the composer's place: for the last turn, and for the one whose reply it is about.
    var frontRequest: Request?
    /// The texts of this turn's replies that are streaming, by message id.
    var streaming: [String: StreamingText] = [:]

    func streamingText(for messageId: String) -> StreamingText { streaming[messageId] ?? .idle }

    static func == (a: TurnState, b: TurnState) -> Bool {
        a.conversationId == b.conversationId && a.role == b.role && a.isLast == b.isLast && a.isLastWithResponses == b.isLastWithResponses
            && a.vendorSelection == b.vendorSelection && a.selectedResponse == b.selectedResponse && a.requests == b.requests
            && a.frontRequest == b.frontRequest && a.streaming.mapValues(ObjectIdentifier.init) == b.streaming.mapValues(ObjectIdentifier.init)
    }
}

/// The states of all turns at one moment.
struct TurnStates {
    private let store: ConversationStore
    private let lastId: String?
    private let lastWithResponsesId: String?
    private let front: TurnState.Request?

    init(_ store: ConversationStore) {
        self.store = store
        lastId = store.blocks.last?.conversationBlockId
        lastWithResponsesId = store.lastResponseBlockId
        front = store.awaitingInputs.isEmpty ? nil : store.waitingRequests.first.map {
            .init(messageId: $0.messageId, request: $0.request, source: store.turnHasSeveralReplies($0.messageId) ? $0.vendor.displayName : nil)
        }
    }

    func state(of block: ConversationBlock) -> TurnState {
        let id = block.conversationBlockId
        var state = TurnState(
            conversationId: store.conversationId, role: store.conversationRole, isLast: id == lastId, isLastWithResponses: id == lastWithResponsesId,
            vendorSelection: store.getVendorSelection(for: id), selectedResponse: store.getSelectedResponse(for: id)
        )
        for message in block.responseMessages {
            state.requests[message.messageId] = store.awaitingInputs[message.messageId]
            let text = store.streamingText(for: message.messageId)
            if text !== StreamingText.idle { state.streaming[message.messageId] = text }
        }
        if let front, state.isLast || state.requests[front.messageId] != nil { state.frontRequest = front }
        return state
    }
}
