/**
 * Conversation domain models — moved to @genflowly/component-library together
 * with the ConversationWidget. Re-exported here so the app's existing imports
 * keep working from a single source of truth.
 */
import type { ConversationBlock, Message } from '@genflowly/component-library'

export type {
    WebSource,
    LearnedFact,
    Message,
    MessageSender,
    ConversationBlock,
    IConversationContext,
    IConversationUIContext
} from '@genflowly/component-library'

/**
 * One model's share of a reply that also ran on other models (a helper, a For
 * each vendor, a step with its own model): its tokens and what they cost at
 * that model's rates.
 */
export interface ModelUsageShare {
    aiVendor: string
    model: string
    inputTokens?: number
    outputTokens?: number
    tokensReadFromCache?: number
    /** Null when the model has no catalog pricing */
    costUsd?: number | null
}

/**
 * A reply as the app keeps it: the library's Message, plus the reply split by
 * model when it ran on more than one (its own totals stay the whole turn's).
 */
export type ReplyMessage = Message & { usageByModel?: ModelUsageShare[] | null }

/**
 * A turn as the app keeps it: the library's block, plus the message id of its prompt, which names
 * the turn on every page. Absent for a turn sent from this page and one a server sent without it.
 */
export type ConversationTurn = ConversationBlock & { promptMessageId?: string }

/** One vendor's tokens and cost over the replies of turns that aren't loaded. */
export interface VendorUsage {
    aiVendor: string | null
    inputTokens?: number | null
    outputTokens?: number | null
    totalTokens?: number | null
    tokensReadFromCache?: number | null
    costUsd?: number | null
}

/** What lies before the loaded turns of a chat that comes in parts. */
export interface OlderTurns {
    /** Names the page before; only the server reads it. */
    cursor: string
    /** How many turns aren't loaded: the first loaded one is number `turns` + 1. */
    turns: number
    usage: VendorUsage[]
}

/** A turn as one line, for the Outline of a chat whose turns aren't all loaded. */
export interface OutlineTurn {
    promptMessageId: string
    responseMessageIds: string[]
    /** The start of the prompt. */
    preview: string
}
