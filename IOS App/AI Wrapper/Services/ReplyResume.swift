import Foundation
import Network
import UIKit

/// Where a reply's durable run has got to on this client: the run, and the last event applied.
/// A dropped stream reattaches after [lastSeq], so nothing is shown twice or lost.
@MainActor
final class ReplyCursor {
    var runId: String?
    var lastSeq = 0
    /// False once a reattach finds the run over: its reply is saved, nothing more will stream.
    var active = true
    /// The run is over, and the server says that its reply may not be saved either.
    var isLost = false

    init(runId: String? = nil) { self.runId = runId }
}

/// A look for the saved copy of a reply whose stream broke. The server saves a reply made again under the id of the one
/// before, when it is whole: until then, that id still has the text of the old one.
struct SavedReplyLook {
    let conversationId: String
    let messageId: String
    /// The message that a reply made again answers. It can lie in an older part of the chat.
    var turnId: String?
    /// The texts that a reply made again takes the place of; nil for one that was made for the first time.
    var replaced: Set<String>?
    /// Where the last look ended.
    var cursor: String?
    /// The message lies further back than is worth waiting for, and the parts of a chat before it only get more.
    var isTooFarBack = false

    /// Nobody has stopped the reply that is looked for: a stopped one is the one before.
    func isWanted(_ saved: Message) -> Bool {
        guard !saved.text.isEmpty else { return false }
        guard let replaced else { return true }
        return !replaced.contains(saved.text) && saved.stopReason != StopReasonNote.cancelled
    }
}

/// When a dropped reply stream can usefully reconnect: the app is in the foreground and has a
/// network path. iOS closes a suspended app's sockets, so a retry in the background only fails.
@MainActor
final class ReconnectGate {
    static let shared = ReconnectGate()

    private let monitor = NWPathMonitor()
    private(set) var isOnline = true

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor in self?.isOnline = satisfied }
        }
        monitor.start(queue: DispatchQueue(label: "ReconnectGate"))
    }

    var isOpen: Bool { isOnline && UIApplication.shared.applicationState == .active }

    /// Returns once the app is in the foreground and online. A suspended app doesn't run, so this
    /// costs nothing while away; the check after return is at most half a second late.
    func waitUntilOpen() async {
        while !isOpen && !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
    }
}

/// Asks iOS to keep the app running briefly after it leaves the foreground, so a short reply
/// can finish on its open stream, and a change of who has access can still be sent. Ends at [end]
/// or when iOS calls time, whichever is first.
@MainActor
final class BackgroundTime {
    /// What the app is kept running for now.
    private(set) static var names: [String] = []
    private let name: String
    private var id: UIBackgroundTaskIdentifier = .invalid

    init(_ name: String) {
        self.name = name
        id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            MainActor.assumeIsolated { self?.end() }
        }
        if id != .invalid { Self.names.append(name) }
    }

    func end() {
        guard id != .invalid else { return }
        if let index = Self.names.firstIndex(of: name) { Self.names.remove(at: index) }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

/// A dropped connection rather than a failure: the app was suspended, the network went away,
/// or this client hung up. The server's run carries on, so it's resumed, never reported.
enum NetworkLoss {
    static func matches(_ error: Error) -> Bool {
        if error is StreamTruncatedError || error is CancellationError || (error as? APIError)?.status == APIError.noAnswer { return true }
        guard let code = (error as? URLError)?.code else { return false }
        return [.networkConnectionLost, .notConnectedToInternet, .timedOut, .cancelled,
                .cannotConnectToHost, .dataNotAllowed, .internationalRoamingOff].contains(code)
    }
}

/// A reply whose recovery gave up after several attempts in the foreground. Reported once.
struct ReplyRecoveryFailed: Error, CustomStringConvertible {
    let underlying: Error
    var description: String { "Reply recovery gave up: \(underlying)" }
}
