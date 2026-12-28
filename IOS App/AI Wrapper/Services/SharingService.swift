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

    static func share(token: String, item: SharedItem, customerId: String, role: String) async throws {
        switch item {
        case .conversation(let id): try await ConversationService.shareConversation(token: token, conversationId: id, targetCustomerId: customerId, role: role)
        case .instruction(let id): try await InstructionService.shareInstruction(token: token, instructionId: id, targetCustomerId: customerId, role: role)
        case .part(let id): try await PartService.share(token: token, partId: id, targetCustomerId: customerId, role: role)
        }
    }

    static func unshare(token: String, item: SharedItem, customerId: String) async throws {
        switch item {
        case .conversation(let id): try await ConversationService.unshareConversation(token: token, conversationId: id, targetCustomerId: customerId)
        case .instruction(let id): try await InstructionService.unshareInstruction(token: token, instructionId: id, targetCustomerId: customerId)
        case .part(let id): try await PartService.unshare(token: token, partId: id, targetCustomerId: customerId)
        }
    }
}
