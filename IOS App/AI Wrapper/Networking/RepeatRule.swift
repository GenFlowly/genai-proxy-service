import Foundation

/// Which failed calls may be sent again (UA-854), as on the web (genai-react-app/src/utils/repeatRule.ts). A read always.
/// A change only when the server did nothing of it, or when it is a `SafeChange`: a repeat of any other can make a second
/// item or pay for a second reply.
enum RepeatRule {
    /// The changes that may be sent again after any failure, each checked on the server: made twice, they leave what once
    /// leaves. Never one that makes an item, runs a model or starts something, nor a deletion whose second answer is
    /// "not found": the person would read that it failed.
    enum SafeChange {
        /// Changes nothing: a POST only for its body.
        case check
        /// Reads the account of the token's person, or makes the only one.
        case signIn
        /// Sets one value.
        case setting
        /// Replaces or removes the one key, or connection, of its provider.
        case providerKey
        case macRevoked
        case pin
        case readMark
        case chatProject
        case projectName
        /// Gives access. Taking it away isn't here: a second try can be refused.
        case share
        /// Blocks or unblocks a person. Blocking the owner of an item isn't here: the item is out of reach by then.
        case block
        /// Names the revision it replaces: the server refuses the second one.
        case draftSave
        case stopReply
        /// An upload address nobody has used yet.
        case fileUpload
    }

    /// What became of a change that failed: the server did nothing of it, it says itself what is wrong, or nobody knows.
    enum Outcome { case nothingDone, said, unknown }

    /// RATE_LIMITED is answered before the call is read, SERVER_BUSY before the work starts, but for the first message of
    /// a chat (GenerateTextStreamService).
    private static let nothingDoneCodes: Set<String> = ["RATE_LIMITED", serverBusy]
    static let serverBusy = "SERVER_BUSY"

    /// A 500 is an unexpected failure at any point of the work, whatever its code. A 502, 503 or 504 with no code is a
    /// gateway's, whose server may still be at work.
    static func outcome(status: Int, code: String?) -> Outcome {
        if let code, nothingDoneCodes.contains(code) { return .nothingDone }
        return status == 500 || (status > 500 && (code ?? "").isEmpty) ? .unknown : .said
    }
}

extension Notification.Name {
    /// A change may have been done without an answer. What shows such items asks for them again, so that the person can check.
    static let changeUnconfirmed = Notification.Name("changeUnconfirmed")
}

extension Error {
    /// Nobody knows whether the change was done.
    var isAnswerLost: Bool { (self as? APIError)?.code == APIError.answerLostCode }

    /// The same of any change, also one on the list, whose last try fails in the words of its error.
    var mayBeDone: Bool {
        guard let error = self as? APIError else { return true }
        return isAnswerLost || error.followsUnknown || RepeatRule.outcome(status: error.status, code: error.code) == .unknown
    }

    /// The server's own word that it didn't make the change, and won't. That there were too many calls is none.
    var isRefusal: Bool {
        guard !mayBeDone, let error = self as? APIError else { return false }
        return error.status != 429 && RepeatRule.outcome(status: error.status, code: error.code) == .said
    }

    /// The draft isn't at the revision the change named.
    var isDraftChanged: Bool { (self as? APIError)?.code == "VERSION_DRAFT_CHANGED" }

    /// What to say of a change that failed: `refused`, the screen's own words, only when it was not done.
    func changeFailure(_ refused: String) -> String { isAnswerLost || self is MayBeUndone ? localizedDescription : refused }

    /// Another key was saved while this one was tried: that one stays.
    var isKeyChangedMeanwhile: Bool { (self as? APIError)?.code == "KEY_CHANGED_MEANWHILE" }
}
