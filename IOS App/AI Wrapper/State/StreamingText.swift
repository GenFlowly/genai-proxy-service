import Foundation
import Combine

/// A streaming reply's text as its card shows it. Every turn on screen watches the store's
/// `blocks`, so writing each streamed update there renders the whole conversation again; only
/// the reply's own card watches this.
@MainActor
final class StreamingText: ObservableObject {
    /// Stands in for a reply that isn't streaming: its card shows the message's own text.
    static let idle = StreamingText()

    @Published fileprivate(set) var text = ""
}

/// One reply's streamed text. Its card gets it at most every `cardInterval`; the store's
/// `blocks` get it when the reply first shows some, then every `blocksInterval`, and in full on
/// `flush(everywhere:)`.
@MainActor
final class StreamedReplyText {
    static let cardInterval: TimeInterval = 0.1
    static let blocksInterval: TimeInterval = 1

    let streaming = StreamingText()
    var text = ""

    private let writeBlocks: (String) -> Void
    private var cardAt = Date.distantPast
    private var blocksAt = Date.distantPast
    private var blocksHaveText = false
    private var trailing: Task<Void, Never>?

    init(writeBlocks: @escaping (String) -> Void) {
        self.writeBlocks = writeBlocks
    }

    func append(_ chunk: String) {
        text += chunk
        if Date().timeIntervalSince(cardAt) >= Self.cardInterval {
            flush()
        } else if trailing == nil {
            // Text that arrives just before a pause (a tool call, a slow model) still shows.
            trailing = Task { [weak self] in
                try? await Task.sleep(for: .seconds(Self.cardInterval))
                guard let self, !Task.isCancelled else { return }
                self.trailing = nil
                if self.streaming.text != self.text { self.flush() }
            }
        }
    }

    func flush(everywhere: Bool = false) {
        trailing?.cancel()
        trailing = nil
        if streaming.text != text { streaming.text = text }
        cardAt = Date()
        if everywhere || (!blocksHaveText && !text.isEmpty) || Date().timeIntervalSince(blocksAt) >= Self.blocksInterval {
            writeBlocks(text)
            blocksAt = Date()
            blocksHaveText = !text.isEmpty
        }
    }
}
