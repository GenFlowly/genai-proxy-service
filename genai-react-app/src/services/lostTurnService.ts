import { ConversationBlock, Message } from '../models/conversation.models'
import { Space } from '../models/conversationHistory.models'
import { getConversation, GetConversationResponse } from './conversationService'
import { getCustomerConversations } from './conversationHistoryService'
import { sleep, waitUntilReachable } from './followRunService'
import { STOP_REASON_CANCELLED } from './generateTextStreamService'
import { endpoints } from '../config/endpoints'
import { needsNetwork } from '../utils/repeatRule'
import { parseServerDate } from '../utils/timeUtils'

/** The server saves a message and starts its run within a moment; a look before that finds nothing. */
const LOOK_AFTER_MS = 3000
/** How far this device's clock may be ahead of the server's for a chat to count as opened by the turn. */
const CLOCK_SLACK_MS = 60_000
/** The newest chats of a space that a look reads. */
const NEWEST_CHATS = 5

/** A turn that went out and got no answer. */
export interface LostTurn {
    /** The chat it was sent in; empty for the first message of a new one. */
    conversationId: string
    space: Space
    prompt: string
    vendor: string
    /** When its message first went out. */
    sentAt: number
    /** When the page sent the same words in other messages whose ids it never got. */
    sameWordsSentAt: readonly number[]
    /** The chats the page knew of when it was sent. */
    knownConversationIds: ReadonlySet<string>
    /** The replies the page showed when it was sent. */
    shownMessageIds: ReadonlySet<string>
    /** The message it answers again, when the page knows its id. */
    messageId?: string
    /** The reply it makes again. */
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

/** Whether what the server dates [at] comes from this turn, and not from another message with the same words. */
function sentThen(at: number | undefined, turn: LostTurn): boolean {
    return turn.sameWordsSentAt.every(other => at !== undefined && Math.abs(at - turn.sentAt) < Math.abs(at - other))
}

/** The turn's message in the chat. One without a known id is newer than everything that the page showed. */
function messageOf({ blocks }: GetConversationResponse, turn: LostTurn): ConversationBlock | undefined {
    if (turn.messageId) return blocks.find(b => b.responseMessages.some(m => m.previousMessageId === turn.messageId))
    const lastShown = blocks.map(b => b.responseMessages.some(m => turn.shownMessageIds.has(m.messageId))).lastIndexOf(true)
    const newest = blocks.slice(lastShown + 1).reverse().find(b => b.prompt === turn.prompt)
    return newest && sentThen(newest.sentAt, turn) ? newest : undefined
}

/**
 * The reply that is being made, or is saved by now. One made again can be saved under a new id or under the id of the
 * one it replaces; under that id, the server names no reply for the run, only the run.
 */
function replyOf(chat: GetConversationResponse, turn: LostTurn): FoundTurn | null {
    const message = messageOf(chat, turn)
    if (!message) return null
    const { conversationId, blocks, pendingRunId, pendingRuns = [] } = chat
    const isNew = (m: Message) => !turn.shownMessageIds.has(m.messageId)
    const replaces = (m: Message) => m.messageId === turn.replaced?.messageId

    // The last message carries every run, also one that answers an earlier message again.
    const running = (turn.messageId ? blocks.flatMap(b => b.responseMessages) : message.responseMessages)
        .find(m => m.isLoading && m.aiVendor === turn.vendor && (isNew(m) || replaces(m)))
    if (running) {
        return {
            conversationId,
            reply: { ...running, previousMessageId: turn.messageId ?? running.previousMessageId },
            runId: pendingRuns.find(run => run.messageId === running.messageId)?.runId,
        }
    }

    const saved = message.responseMessages.filter(m => !m.isLoading && m.aiVendor === turn.vendor)
    const reply = saved.find(isNew) ?? saved.find(replaces)
    if (!reply) return null
    if (pendingRunId && !turn.siblingsAtWork && message === blocks[blocks.length - 1] && !pendingRuns.some(run => run.runId === pendingRunId)) {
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
            && createdAt !== undefined && createdAt >= turn.sentAt - CLOCK_SLACK_MS && sentThen(createdAt, turn)
    })
    for (const { conversationId } of candidates) {
        const chat = await getConversation(token, conversationId)
        if (chat?.blocks.length !== 1 || chat.blocks[0].prompt !== turn.prompt) continue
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
