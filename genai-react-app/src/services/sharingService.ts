import { PUBLIC, SearchUserResponse } from '../models/user.models'
import { noticeSaid } from '../stores/hostRefusalStore'
import { accessOf, changeEach, startChange } from '../utils/changeOrder'
import { endsUnknown } from '../utils/repeatRule'
import { ServerMessageError } from '../utils/serverMessage'
import { shareConversation, unshareConversation } from './conversationService'
import { shareInstruction, unshareInstruction } from './instructionService'
import { ModerationError } from './moderationService'
import { sharePart, unsharePart } from './partService'

/** One person's access that a save of sharing couldn't change. */
export interface SharingFailure {
    user: SearchUserResponse
    /** Whether the access was to be taken away. */
    removed: boolean
    /** Whether it may have been changed all the same. */
    unsure: boolean
    error: unknown
}

/** A save of sharing that didn't change everybody's access. That of the others was changed. */
export class SharingError extends Error {
    constructor(readonly failures: readonly SharingFailure[]) {
        super('Sharing was saved in part or not at all')
        this.name = 'SharingError'
    }
}

const EVERYONE: SearchUserResponse = { customerId: PUBLIC, username: 'Public' }
const isEveryone = ({ customerId }: SearchUserResponse) => customerId === PUBLIC

/** Whether the server says itself, for the person to read, why it didn't make a change the last time it was sent. */
export function saysWhy(error: unknown): error is ModerationError | ServerMessageError {
    if (noticeSaid(error)) return false
    return error instanceof ModerationError
        || (error instanceof ServerMessageError && !!error.code && error.status >= 400 && error.status < 500)
}

/** Whether nothing was done of a change, however often it was sent. A 429 is no word about the change itself. */
function isRefusal(error: unknown): boolean {
    return saysWhy(error) && !endsUnknown(error) && !(error instanceof ServerMessageError && error.status === 429)
}

/**
 * Whether the server may have made a change that failed with [error]. A removal says so itself (ANSWER_LOST). A grant is
 * sent again after any failure, and only a refusal that no unanswered try came before says that it gave nothing.
 */
function mayBeMade(error: unknown, removes: boolean): boolean {
    return noticeSaid(error) || (!removes && !isRefusal(error))
}

/** A person this page gives access to an item. Once it is [sent], they may have that access, whatever its answer. */
interface Grant {
    user: SearchUserResponse
    sent: boolean
}

/** By the access they give, until it is taken away again. */
const grants = new Map<string, Grant>()

/** The account that gave them is off the page. */
export function forgetGrants(): void {
    grants.clear()
}

/**
 * Takes access to an item away from [removed], then gives it to [users] with their roles. A refusal doesn't end it:
 * nobody keeps access because somebody else's couldn't be changed. Only access for everyone comes before that, and when
 * it isn't given, nobody loses theirs: it is what replaces it. A person whose access is changed again while this is
 * going on is left to that newer change: a grant that waits must not bring back access taken away since.
 *
 * The owner's save that isn't for everyone takes everyone's access away, also when [removed] doesn't name it: a grant on
 * its way isn't in the list that [removed] comes from. The server lets nobody else change that access.
 *
 * A save with no [users] means nobody: it also ends the grants of this page that [removed] doesn't name. One that isn't
 * sent yet never is, and the access that a sent one may have given is taken away.
 *
 * Rejects with a [SharingError] that names everybody whose access didn't change.
 */
export async function saveSharing(
    token: string,
    kind: 'conversation' | 'instruction' | 'part',
    itemId: string,
    users: SearchUserResponse[],
    removed: SearchUserResponse[],
    isOwner: boolean
): Promise<void> {
    const [share, unshare] = {
        conversation: [shareConversation, unshareConversation] as const,
        instruction: [shareInstruction, unshareInstruction] as const,
        part: [sharePart, unsharePart] as const,
    }[kind]
    const thingOf = ({ customerId }: SearchUserResponse) => accessOf(kind, itemId, customerId)
    const stepFor = (user: SearchUserResponse, removes: boolean) => ({
        user,
        removes,
        thing: thingOf(user),
        make: async () => {
            const everyone = removes && failures.find(failure => !failure.removed && isEveryone(failure.user))
            if (everyone) failures.push({ user, removed: true, unsure: false, error: everyone.error })
            else if (removes) {
                const grant = grants.get(thingOf(user))
                await unshare(token, itemId, user.customerId)
                if (grants.get(thingOf(user)) === grant) grants.delete(thingOf(user))
            } else {
                grants.set(thingOf(user), { user, sent: true })
                await share(token, itemId, user.customerId, user.role || 'VIEW')
            }
        },
    })
    const failures: SharingFailure[] = []
    const unlisted = isOwner && ![...users, ...removed].some(isEveryone) ? [EVERYONE] : []
    if (users.length === 0) {
        for (const [thing, { user, sent }] of Array.from(grants)) {
            if (thing !== thingOf(user)) continue
            // The step of one that is named as well comes later, and replaces this one.
            if (sent) unlisted.push(user)
            else {
                startChange(thing)
                grants.delete(thing)
            }
        }
    }
    users.forEach(user => grants.set(thingOf(user), { user, sent: !!grants.get(thingOf(user))?.sent }))
    await changeEach([
        ...users.filter(isEveryone).map(user => stepFor(user, false)),
        ...[...unlisted, ...removed].map(user => stepFor(user, true)),
        ...users.filter(user => !isEveryone(user)).map(user => stepFor(user, false)),
    ], (error, { user, removes }) => {
        // An editor may take away only the access they gave: this grant of theirs gave none.
        if (!isOwner && unlisted.includes(user) && isRefusal(error)) return
        failures.push({ user, removed: removes, unsure: unlisted.includes(user) || mayBeMade(error, removes), error })
    })
    if (failures.length > 0) throw new SharingError(failures)
}
