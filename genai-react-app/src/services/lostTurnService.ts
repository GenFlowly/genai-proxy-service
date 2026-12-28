import { Message } from '../models/conversation.models'
import { Space } from '../models/conversationHistory.models'
import { getConversation, GetConversationResponse } from './conversationService'
import { getCustomerConversations } from './conversationHistoryService'
import { sleep, waitUntilReachable } from './followRunService'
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
    sentAt: number
    /** The chats the page knew of when it was sent. */
    knownConversationIds: ReadonlySet<string>
    /** The replies the page showed when it was sent. */
    shownMessageIds: ReadonlySet<string>
    /** The reply it makes again. */
    replaced?: Pick<Message, 'messageId' | 'text'>
}

/** What the server has of it: the chat, and the vendor's reply with the run that still makes it. */
export interface FoundTurn {
    conversationId: string
    reply?: Message
    runId?: string
}

/** A new chat holds its reply under any id; in an older one the reply must be none that the page showed before. */
function replyOf(chat: GetConversationResponse, turn: LostTurn): FoundTurn | null {
    const block = [...chat.blocks].reverse().find(b => b.prompt === turn.prompt)
    const reply = block?.responseMessages.find(m => m.aiVendor === turn.vendor && (
        m.messageId === turn.replaced?.messageId ? m.text !== turn.replaced.text : !turn.shownMessageIds.has(m.messageId)
    ))
    if (!reply) return null
    return {
        conversationId: chat.conversationId,
        reply,
        runId: chat.pendingRuns?.find(run => run.messageId === reply.messageId)?.runId,
    }
}

async function openedBy(token: string, turn: LostTurn): Promise<FoundTurn | null> {
    const { conversations } = await getCustomerConversations(token, NEWEST_CHATS, null, turn.space)
    const candidates = conversations.filter(c =>
        !turn.knownConversationIds.has(c.conversationId)
        && !!c.createdAt && (parseServerDate(c.createdAt)?.getTime() ?? 0) >= turn.sentAt - CLOCK_SLACK_MS)
    for (const { conversationId } of candidates) {
        const chat = await getConversation(token, conversationId)
        if (chat?.blocks.length === 1 && chat.blocks[0].prompt === turn.prompt) return replyOf(chat, turn) ?? { conversationId }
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
