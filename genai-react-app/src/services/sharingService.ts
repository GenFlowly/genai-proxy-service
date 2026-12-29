import { PUBLIC, SearchUserResponse } from '../models/user.models'
import { noticeSaid } from '../stores/hostRefusalStore'
import { mayBeUndone } from '../utils/accessCalls'
import { isOfLeftAccount } from '../utils/accountFetch'
import { accessOf, ChangeReplacedError, changeEach, isReplaced, startChange } from '../utils/changeOrder'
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

/** The server may still make a change of the same access that got no answer, or that isn't sent yet. */
class MayBeUndoneError extends Error { }

/** Everyone's access is the owner's to take away. The server refuses it to anybody else, so it isn't asked. */
export class OwnersOnlyError extends Error { }

type ItemKind = 'conversation' | 'instruction' | 'part'

const callsOf = (kind: ItemKind) => ({
    conversation: { share: shareConversation, unshare: unshareConversation },
    instruction: { share: shareInstruction, unshare: unshareInstruction },
    part: { share: sharePart, unshare: unsharePart },
})[kind]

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
    return error instanceof MayBeUndoneError || noticeSaid(error) || (!removes && !isRefusal(error))
}

/** Gives [customerId] access to an item with [role], or takes it away, after every older change of it (accessCalls). */
async function setAccess(token: string, kind: ItemKind, itemId: string, customerId: string, role: 'VIEW' | 'EDIT' | null): Promise<void> {
    if (role) await callsOf(kind).share(token, itemId, customerId, role)
    else await callsOf(kind).unshare(token, itemId, customerId)
    if (mayBeUndone(token, { thing: accessOf(kind, itemId, customerId), gives: role })) throw new MayBeUndoneError()
}

/** By access: the newest save that sets it. Of the account on the page. */
let newestSaves = new Map<string, object>()

/** Begins a save of [things]. Answers whether it is still the newest one of a thing. */
function beginSave(things: readonly string[]): (thing: string) => boolean {
    const save = {}
    const theirs = newestSaves
    things.forEach(thing => theirs.set(thing, save))
    return thing => theirs.get(thing) === save
}

/**
 * Puts a part in the Library, or takes it out. Rejects with a [SharingError] when nobody knows whether it is there now,
 * and with a [ChangeReplacedError] when a newer change of it has begun: that one says how it went.
 */
export async function setInLibrary(token: string, partId: string, inLibrary: boolean): Promise<void> {
    const thing = accessOf('part', partId, PUBLIC)
    const isNewest = beginSave([thing])
    try {
        await setAccess(token, 'part', partId, PUBLIC, inLibrary ? 'VIEW' : null)
    } catch (error) {
        if (isOfLeftAccount(error)) throw error
        if (isReplaced(error) || !isNewest(thing)) throw new ChangeReplacedError()
        throw mayBeMade(error, !inLibrary) ? new SharingError([{ user: EVERYONE, removed: !inLibrary, unsure: true, error }]) : error
    }
    if (!isNewest(thing)) throw new ChangeReplacedError()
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
    newestSaves = new Map()
}

/**
 * Takes access to an item away from [removed], then gives it to [users] with their roles. A refusal doesn't end it:
 * nobody keeps access because somebody else's couldn't be changed. Only access for everyone comes before that, and when
 * it isn't given, nobody loses theirs: it is what replaces it. A person whose access is changed again while this is
 * going on is left to that newer change: a grant that waits must not bring back access taken away since.
 *
 * The owner's save that isn't for everyone takes everyone's access away, also when [removed] doesn't name it: a grant on
 * its way isn't in the list that [removed] comes from. Nobody else's save asks for that ([OwnersOnlyError]).
 *
 * Every change waits for the answers to older ones of the same access. One that is made while an older one never got its
 * answer is unsure: the server may still make that one.
 *
 * A save with no [users] means nobody: it also ends the grants of this page that [removed] doesn't name. One that isn't
 * sent yet never is, and the access that a sent one may have given is taken away; not everyone's by an editor, who
 * can't have given it. A save for some people leaves those grants be, and names whoever may still get access from one:
 * the list it comes from doesn't show them.
 *
 * Rejects with a [SharingError] that names everybody whose access didn't change, or with a [ChangeReplacedError] when a
 * newer change of somebody's has begun, also of one that this save made: the newer one says how it went. Once the
 * account has left the page, it ends as every call for it does (leftThePage).
 */
export async function saveSharing(
    token: string,
    kind: ItemKind,
    itemId: string,
    users: SearchUserResponse[],
    removed: SearchUserResponse[],
    isOwner: boolean
): Promise<void> {
    const thingOf = ({ customerId }: SearchUserResponse) => accessOf(kind, itemId, customerId)
    const stepFor = (user: SearchUserResponse, removes: boolean) => ({
        user,
        removes,
        thing: thingOf(user),
        make: async () => {
            const everyone = removes && failures.find(failure => !failure.removed && isEveryone(failure.user))
            if (everyone) failures.push({ user, removed: true, unsure: false, error: everyone.error })
            else if (removes && isEveryone(user) && !isOwner) failures.push({ user, removed: true, unsure: false, error: new OwnersOnlyError() })
            else if (removes) {
                const grant = grants.get(thingOf(user))
                await setAccess(token, kind, itemId, user.customerId, null)
                if (grants.get(thingOf(user)) === grant) grants.delete(thingOf(user))
            } else {
                grants.set(thingOf(user), { user, sent: true })
                await setAccess(token, kind, itemId, user.customerId, user.role || 'VIEW')
            }
        },
    })
    const failures: SharingFailure[] = []
    const unlisted = isOwner && ![...users, ...removed].some(isEveryone) ? [EVERYONE] : []
    if (users.length === 0) {
        for (const [thing, { user, sent }] of Array.from(grants)) {
            if (thing !== thingOf(user)) continue
            // One that is named as well has a later step, and only that one is made.
            if (sent && (isOwner || !isEveryone(user))) unlisted.push(user)
            else {
                startChange(thing)
                grants.delete(thing)
            }
        }
    }
    users.forEach(user => grants.set(thingOf(user), { user, sent: !!grants.get(thingOf(user))?.sent }))
    const steps = [
        ...users.filter(isEveryone).map(user => stepFor(user, false)),
        ...[...unlisted, ...removed].map(user => stepFor(user, true)),
        ...users.filter(user => !isEveryone(user)).map(user => stepFor(user, false)),
    ]
    const things = steps.map(({ thing }) => thing)
    const isNewest = beginSave(things)
    let left: unknown
    const gaveWay = await changeEach(steps, (error, { user, removes }) => {
        if (isOfLeftAccount(error)) {
            left = error
            return
        }
        // An editor may take away only the access they gave: this grant of theirs gave none, and never will once it is answered.
        if (!isOwner && unlisted.includes(user) && isRefusal(error) && !mayBeUndone(token, { thing: thingOf(user), gives: null })) return
        failures.push({ user, removed: removes, unsure: unlisted.includes(user) || mayBeMade(error, removes), error })
    })
    if (left) throw left
    if (!users.some(isEveryone)) {
        grants.forEach(({ user, sent }, thing) => {
            if (thing !== thingOf(user) || things.includes(thing) || isEveryone(user)) return
            if (!sent || mayBeUndone(token, { thing, gives: null })) failures.push({ user, removed: true, unsure: true, error: new MayBeUndoneError() })
        })
    }
    const mine = failures.filter(({ user }) => !things.includes(thingOf(user)) || isNewest(thingOf(user)))
    if (mine.length > 0) throw new SharingError(mine)
    if (gaveWay || !things.every(isNewest)) throw new ChangeReplacedError()
}
