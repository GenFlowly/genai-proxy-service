/**
 * Conversation domain models — moved to @genflowly/component-library together
 * with the ConversationWidget. Re-exported here so the app's existing imports
 * keep working from a single source of truth.
 */
import type { Message } from '@genflowly/component-library'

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
