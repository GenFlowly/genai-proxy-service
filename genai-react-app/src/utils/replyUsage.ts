import { Message, ModelUsageShare, ReplyMessage } from '../models/conversation.models'
import type { AIUsageMetrics } from '../services/getAIUsageService'

/** [message]'s split by model; null when it ran on one model or its usage isn't known yet. */
export function usageByModelOf(message: Message): ModelUsageShare[] | null {
    return (message as ReplyMessage).usageByModel ?? null
}

/** [message] with the usage the server saved for it. */
export function withUsage(message: Message, metrics: AIUsageMetrics): ReplyMessage {
    return {
        ...message,
        inputTokens: metrics.inputTokens,
        outputTokens: metrics.outputTokens,
        totalTokens: metrics.totalTokens,
        tokensReadFromCache: metrics.tokensReadFromCache ?? 0,
        costUsd: metrics.costUsd ?? null,
        usageByModel: metrics.usageByModel ?? null,
    }
}
