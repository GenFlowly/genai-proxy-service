import Foundation

/// Who has access to a chat, an instruction or a part (src/services/sharingService.ts).
enum SharingService {
    static func users(token: String, item: SharedItem) async throws -> [SearchUserResponse] {
        switch item {
        case .conversation(let id): return try await ConversationService.getSharedUsers(token: token, conversationId: id)
        case .instruction(let id): return try await InstructionService.getInstructionSharedUsers(token: token, instructionId: id)
        case .part(let id): return try await PartService.sharedUsers(token: token, partId: id)
        }
    }

    /// Gives `user` access to an item with a role, or takes it away, on its own or as a part of `save`. The failure when it
    /// wasn't done, or when an older change may still undo it. Throws only when a newer change decides.
    static func setAccess(_ access: Access, of user: SearchUserResponse, in save: Change? = nil, token: String) async throws -> SharingFailure? {
        let changes = APIClient.transport.changes
        let save = save ?? changes.begin([access.thing])
        let wasOnline = APIClient.transport.isOnline()
        do {
            try await ChangeOrder.$save.withValue(save) {
                if let role = access.role {
                    changes.granted[access.item, default: [:]][user.customerId] = user
                    try await share(token: token, item: access.item, customerId: user.customerId, role: role)
                } else {
                    try await unshare(token: token, item: access.item, customerId: user.customerId)
                    changes.granted[access.item]?[user.customerId] = nil
                }
            }
            return nil
        } catch {
            guard !error.isReplaced else { throw error }
            guard save.isNewest(of: access.thing) else { throw ChangeReplaced() }
            let mayBeDone = error.mayBeDone && !(error is URLError && APIClient.neverLeft(wasOnline: wasOnline))
            return SharingFailure(user: user, isRemoval: access.role == nil, error: error, mayBeDone: mayBeDone)
        }
    }

    private static func share(token: String, item: SharedItem, customerId: String, role: String) async throws {
        switch item {
        case .conversation(let id): try await ConversationService.shareConversation(token: token, conversationId: id, targetCustomerId: customerId, role: role)
        case .instruction(let id): try await InstructionService.shareInstruction(token: token, instructionId: id, targetCustomerId: customerId, role: role)
        case .part(let id): try await PartService.share(token: token, partId: id, targetCustomerId: customerId, role: role)
        }
    }

    private static func unshare(token: String, item: SharedItem, customerId: String) async throws {
        switch item {
        case .conversation(let id): try await ConversationService.unshareConversation(token: token, conversationId: id, targetCustomerId: customerId)
        case .instruction(let id): try await InstructionService.unshareInstruction(token: token, instructionId: id, targetCustomerId: customerId)
        case .part(let id): try await PartService.unshare(token: token, partId: id, targetCustomerId: customerId)
        }
    }
}
