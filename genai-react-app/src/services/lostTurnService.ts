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
    /** The reply it makes again: the last one that the server named, not a try that got no answer. */
    replaced?: Pick<Message, 'messageId' | 'text'>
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
    const replaces = (m: Message) => m.messageId === turn.replaced?.messageId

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
    // Nobody has stopped this turn: a stopped reply is the one from before.
    const isOld = reply.stopReason === STOP_REASON_CANCELLED || (replaces(reply) && reply.text === turn.replaced?.text)
    return isOld ? null : { conversationId, reply }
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
        if (chat?.blocks.length !== 1 || !messageOf(chat, turn)) continue
        const found = replyOf(chat, turn)
        if (found) return found
        if (!chat.blocks[0].responseMessages.some(m => m.aiVendor === turn.vendor)) return { conversationId }
    }
    return null
}

/**
 * Looks once for a turn whose answer never came: the server may have saved the message, and be at work on the reply.
 * Waits until the page can reach it. Null when nothing is found, which doesn't say that the message never arrived.
 * Rejects with an AbortError when [signal] aborts (Stop).
 */
export async function findLostTurn(getToken: () => Promise<string>, turn: LostTurn, signal?: AbortSignal): Promise<FoundTurn | null> {
    if (needsNetwork(endpoints.generateTextStream)) await waitUntilReachable(signal)
    await sleep(LOOK_AFTER_MS, signal)
    try {
        const token = await getToken()
        if (!turn.conversationId) return await openedBy(token, turn)
        const chat = await getConversation(token, turn.conversationId)
        return chat && replyOf(chat, turn)
    } catch (error) {
        console.warn('Looking for the turn failed', error)
        return null
    }
}
