import { SearchUserResponse } from '../models/user.models'
import { accessOf, changeEach } from '../utils/changeOrder'
import { shareConversation, unshareConversation } from './conversationService'
import { shareInstruction, unshareInstruction } from './instructionService'
import { sharePart, unsharePart } from './partService'

/**
 * Gives [users] access to an item with their roles, and takes it away from [removed]. A person whose access is changed
 * again while this is going on is left to that newer change: a grant that waits must not bring back access taken away
 * since.
 */
export function saveSharing(
    token: string,
    kind: 'conversation' | 'instruction' | 'part',
    itemId: string,
    users: SearchUserResponse[],
    removed: SearchUserResponse[]
): Promise<void> {
    const [share, unshare] = {
        conversation: [shareConversation, unshareConversation] as const,
        instruction: [shareInstruction, unshareInstruction] as const,
        part: [sharePart, unsharePart] as const,
    }[kind]
    const thing = (user: SearchUserResponse) => accessOf(kind, itemId, user.customerId)
    return changeEach([
        ...users.map(user => ({ thing: thing(user), make: () => share(token, itemId, user.customerId, user.role || 'VIEW') })),
        ...removed.map(user => ({ thing: thing(user), make: () => unshare(token, itemId, user.customerId) })),
    ])
}
