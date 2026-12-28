import { ConversationBlock, Message } from '../models/conversation.models'
import { Space } from '../models/conversationHistory.models'
import { getConversation, GetConversationResponse } from './conversationService'
import { getCustomerConversations } from './conversationHistoryService'
import { sleep, waitUntilReachable } from './followRunService'
import { STOP_REASON_CANCELLED } from './generateTextStreamService'
import { endpoints } from '../config/endpoints'
import { promptIdOf } from '../context/OlderTurnsContext'
import { needsNetwork } from '../utils/repeatRule'
import { parseServerDate } from '../utils/timeUtils'

/** The server saves a message and starts its run within a moment; a look before that finds nothing. */
const LOOK_AFTER_MS = 3000
/** How far this device's clock may be ahead of the server's for a message or a chat to count as the turn's. */
const CLOCK_SLACK_MS = 60_000
/** The newest chats of a space that a look reads. */
const NEWEST_CHATS = 5
/** The pages of a chat that a search reads back: some chats go back further than is worth waiting for. */
const MOST_PAGES = 10

/** What the page showed of a reply that is made again. */
export type ReplacedReply = Pick<Message, 'messageId' | 'text' | 'stopReason'>

/** A turn that went out and got no answer. */
export interface LostTurn {
    /** The chat it was sent in; empty for the first message of a new one. */
    conversationId: string
    space: Space
    prompt: string
    attachmentIds: readonly string[]
    /** Who sent it, when the page knows. */
    customerId: string | null
    vendor: string
    /** When its message first went out. */
    sentAt: number
    /** When the page sent the same words and files in other messages whose ids it never got. */
    sameWordsSentAt: readonly number[]
    /** The chats the page knew of when it was sent. */
    knownConversationIds: ReadonlySet<string>
    /** Every reply that the page had shown by then, earlier versions of one made again included. */
    shownMessageIds: ReadonlySet<string>
    /** The message it answers again, when the page knows its id. */
    messageId?: string
    /** What the server may still have in place of the reply it makes again, all under one id. */
    replaced: readonly ReplacedReply[]
    /** Whether the page is at work on other replies to the same message. */
    siblingsAtWork: boolean
}

/** What the server has of it: the chat, and the vendor's reply with the run that still makes it. */
export interface FoundTurn {
    conversationId: string
    reply?: Message
    runId?: string
}

export const attachmentIdsOf = ({ attachments = [] }: Pick<ConversationBlock, 'attachments'>) => attachments.map(a => a.attachmentId)

export function sameFiles(some: readonly string[], others: readonly string[]): boolean {
    return some.length === others.length && some.every(id => others.includes(id))
}

/** Whether what the server dates [at] comes from this turn, and not from an older message or another with the same words. */
function sentThen(at: number | undefined, turn: LostTurn): boolean {
    if (at !== undefined && at < turn.sentAt - CLOCK_SLACK_MS) return false
    return turn.sameWordsSentAt.every(other => at !== undefined && Math.abs(at - turn.sentAt) < Math.abs(at - other))
}

const isShown = (block: ConversationBlock, turn: LostTurn) => block.responseMessages.some(m => turn.shownMessageIds.has(m.messageId))

/**
 * Whether [reply] is still what the server had before the turn that makes it again: the new one can be saved under the
 * same id, and takes its place only at its end. Nobody has stopped the new one. A reply that the server left out for its
 * size comes with an error in place of its text, which doesn't tell the two apart.
 */
export function isFromBefore(reply: Message, replaced: readonly ReplacedReply[]): boolean {
    const shown = replaced.filter(({ messageId }) => messageId === reply.messageId)
    return shown.some(({ text }) => text === reply.text)
        || (reply.stopReason === STOP_REASON_CANCELLED && shown.some(({ stopReason }) => stopReason === STOP_REASON_CANCELLED))
        || (shown.length > 0 && !reply.text && !!reply.error)
}

/**
 * The turn's message in the chat. One without a known id is newer than everything that the page showed, and since the
 * page can be far behind, only one that says the same, comes from the same person and was sent then is the turn's.
 */
function messageOf({ blocks }: GetConversationResponse, turn: LostTurn): ConversationBlock | undefined {
    if (turn.messageId) return blocks.find(b => promptIdOf(b) === turn.messageId)
    const lastShown = blocks.map(b => isShown(b, turn)).lastIndexOf(true)
    const newest = blocks.slice(lastShown + 1).reverse().find(b => b.prompt === turn.prompt
        && sameFiles(attachmentIdsOf(b), turn.attachmentIds) && (!b.sender || !turn.customerId || b.sender.customerId === turn.customerId))
    return newest && sentThen(newest.sentAt, turn) ? newest : undefined
}

/**
 * The reply that is being made, or is saved by now. One made again can be saved under a new id or under the id of the
 * one it replaces; under that id, the server names no reply for the run, only the run.
 */
function replyOf(chat: GetConversationResponse, turn: LostTurn): FoundTurn | null {
    const message = messageOf(chat, turn)
    if (!message && !turn.messageId) return null
    const { conversationId, blocks, pendingRunId, pendingRuns = [] } = chat
    const isNew = (m: Message) => !turn.shownMessageIds.has(m.messageId)
    const replaces = (m: Message) => turn.replaced.some(({ messageId }) => messageId === m.messageId)

    // The last message carries every run, also one that answers an earlier message again. With a last message that the
    // page doesn't know, a run under a new id is the answer to that one. The page knows it by a saved reply: another
    // model's run, too, is listed there under the id of the reply that it replaces.
    const last = blocks[blocks.length - 1]
    const mayBeNew = !turn.messageId || last === message || last.responseMessages.some(m => !m.isLoading && turn.shownMessageIds.has(m.messageId))
    const runs = (turn.messageId ? blocks : [message!]).flatMap(b => b.responseMessages).filter(m => m.isLoading && m.aiVendor === turn.vendor)
    const running = runs.find(replaces) ?? (mayBeNew ? runs.find(isNew) : undefined)
    if (running) {
        return {
            conversationId,
            reply: { ...running, previousMessageId: turn.messageId ?? running.previousMessageId },
            runId: pendingRuns.find(run => run.messageId === running.messageId)?.runId,
        }
    }

    if (!message) return null
    const saved = message.responseMessages.filter(m => !m.isLoading && m.aiVendor === turn.vendor)
    const reply = saved.find(isNew) ?? saved.find(replaces)
    if (!reply) return null
    if (pendingRunId && !turn.siblingsAtWork && message === last && !pendingRuns.some(run => run.runId === pendingRunId)) {
        return { conversationId, reply, runId: pendingRunId }
    }
    // Nobody has stopped this turn: a stopped reply is one from before, under any id.
    const isOld = reply.stopReason === STOP_REASON_CANCELLED || isFromBefore(reply, turn.replaced)
    return isOld ? null : { conversationId, reply }
}

/** How far back in a chat the search for a message has come. A search that goes on starts there. */
export interface PageSearch {
    /** The page it is at; the newest one without it. */
    cursor?: string
    /** How many pages it went back. */
    steps?: number
    /** Whether it went back as far as it goes, and none of [MOST_PAGES] holds the message. */
    isOver?: boolean
}

/**
 * The page of a chat that holds the message [promptId], looked for from where [search] is, which moves along.
 * The last page read when none holds it.
 */
export async function pageWith(
    token: string, conversationId: string, promptId: string, search: PageSearch, signal?: AbortSignal,
): Promise<GetConversationResponse | null> {
    for (;;) {
        const page = await getConversation(token, conversationId, search.cursor)
        if (!page?.older || page.blocks.some(b => promptIdOf(b) === promptId) || signal?.aborted) return page
        const { steps = 0 } = search
        search.isOver = steps === MOST_PAGES - 1
        if (search.isOver) return page
        search.steps = steps + 1
        search.cursor = page.older.cursor
    }
}

async function openedBy(token: string, turn: LostTurn): Promise<FoundTurn | null> {
    const { conversations } = await getCustomerConversations(token, NEWEST_CHATS, null, turn.space)
    const candidates = conversations.filter(c => {
        const createdAt = c.createdAt ? parseServerDate(c.createdAt)?.getTime() : undefined
        return !turn.knownConversationIds.has(c.conversationId)
            && createdAt !== undefined && sentThen(createdAt, turn)
    })
    for (const { conversationId } of candidates) {
        const chat = await getConversation(token, conversationId)
        // A fork made just now holds older messages.
        if (chat?.blocks.length !== 1 || chat.older || !messageOf(chat, turn)) continue
        const found = replyOf(chat, turn)
        if (found) return found
        if (!chat.blocks[0].responseMessages.some(m => m.aiVendor === turn.vendor)) return { conversationId }
    }
    return null
}

/**
 * Looks once for a turn whose answer never came: the server may have saved the message, and be at work on the reply.
 * Waits until the page can reach it. For a message made again it goes back to the page of the chat that holds it.
 * Null when nothing is found, which doesn't say that the message never arrived.
 * Rejects with an AbortError when [signal] aborts the wait (Stop); aborted later, it reads no further page.
 */
export async function findLostTurn(getToken: () => Promise<string>, turn: LostTurn, signal?: AbortSignal): Promise<FoundTurn | null> {
    if (needsNetwork(endpoints.generateTextStream)) await waitUntilReachable(signal)
    await sleep(LOOK_AFTER_MS, signal)
    try {
        const token = await getToken()
        if (!turn.conversationId) return await openedBy(token, turn)
        const chat = await getConversation(token, turn.conversationId)
        if (!chat) return null
        const found = replyOf(chat, turn)
        // The newest page names every run; what is saved to a message made again can lie before it.
        if (found || !turn.messageId || !chat.older || messageOf(chat, turn)) return found
        const page = await pageWith(token, turn.conversationId, turn.messageId, { cursor: chat.older.cursor }, signal)
        return page && replyOf({ ...chat, blocks: [...page.blocks, ...chat.blocks] }, turn)
    } catch (error) {
        console.warn('Looking for the turn failed', error)
        return null
    }
}
