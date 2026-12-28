import { SearchUserResponse } from '../models/user.models'
import { accessOf, changeEach } from '../utils/changeOrder'
import { shareConversation, unshareConversation } from './conversationService'
import { shareInstruction, unshareInstruction } from './instructionService'
import { sharePart, unsharePart } from './partService'

/** One person's access that a save of sharing couldn't change. */
export interface SharingFailure {
    user: SearchUserResponse
    /** Whether the access was to be taken away. */
    removed: boolean
    error: unknown
}

/** A save of sharing that didn't change everybody's access. That of the others was changed. */
export class SharingError extends Error {
    constructor(readonly failures: readonly SharingFailure[]) {
        super('Sharing was saved in part or not at all')
        this.name = 'SharingError'
    }
}

/**
 * Takes access to an item away from [removed], then gives it to [users] with their roles. A refusal doesn't end it:
 * nobody keeps access because somebody else's couldn't be changed. A person whose access is changed again while this is
 * going on is left to that newer change: a grant that waits must not bring back access taken away since.
 * Rejects with a [SharingError] that names everybody whose access didn't change.
 */
export async function saveSharing(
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
    const stepFor = (user: SearchUserResponse, removes: boolean) => ({
        user,
        removes,
        thing: accessOf(kind, itemId, user.customerId),
        make: () => removes ? unshare(token, itemId, user.customerId) : share(token, itemId, user.customerId, user.role || 'VIEW'),
    })
    const failures: SharingFailure[] = []
    await changeEach(
        [...removed.map(user => stepFor(user, true)), ...users.map(user => stepFor(user, false))],
        (error, { user, removes }) => { failures.push({ user, removed: removes, error }) }
    )
    if (failures.length > 0) throw new SharingError(failures)
}
