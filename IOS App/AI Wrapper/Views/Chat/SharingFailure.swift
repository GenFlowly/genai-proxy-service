import Foundation

/// One person's access that a change couldn't give or take away, as on the web (genai-react-app/src/utils/sharingFailure.ts).
struct SharingFailure {
    let user: SearchUserResponse
    let isRemoval: Bool
    let error: Error
    /// Whether it may have been changed all the same.
    var mayBeDone: Bool

    var isPartGone: Bool { (error as? APIError)?.code == "PART_NOT_FOUND" }

    private var name: String {
        user.customerId == PublicShare.customerId ? L("common.shareFailure.everyone") : "@\(user.username)"
    }

    /// The server's, when it has one for a person to read.
    private var reason: String {
        if mayBeDone { return "" }
        if error is OwnersOnly { return L("common.shareFailure.ownersOnly") }
        if let refusal = ModerationRefusal(error: error) { return refusal.shareMessage }
        guard let body = (error as? APIError)?.body, let message = ServerMessage(body: body), message.code != nil else { return "" }
        return serverMessageText(message)
    }

    /// Whose access a change didn't change, those who can still open the item first, and each reason after those it is for.
    /// Of a part that is gone nobody can say who still opens it.
    static func text(_ failures: [SharingFailure]) -> String {
        if failures.contains(where: \.isPartGone) { return L("common.shareFailure.partGone") }
        let sentences = [(true, false, "canStillOpen"), (true, true, "mayStillOpen"), (false, false, "notSaved"), (false, true, "mayNotBeSaved")]
        var reasons: [String] = []
        for failure in failures where !reasons.contains(failure.reason) { reasons.append(failure.reason) }
        return reasons.flatMap { reason in
            sentences.map { isRemoval, mayBeDone, key in
                let names = failures.filter { $0.reason == reason && $0.isRemoval == isRemoval && $0.mayBeDone == mayBeDone }.map(\.name)
                return names.isEmpty ? "" : L("common.shareFailure.\(key)", ["names": names.joined(separator: ", ")])
            } + [reason]
        }.filter { !$0.isEmpty }.joined(separator: " ")
    }
}

/// Everyone's access is the owner's to take away. The server refuses it to anybody else, so it isn't asked.
struct OwnersOnly: Error {}
