// models/textGen.models.ts
import { AIConfig } from "../context/AIContext";
import { AttachmentRef } from "./attachment.models";

export interface Prompt {
    instructionId: string
    instructionVersion: string
    prompt: string
    attachments?: AttachmentRef[]
}

export interface GenerateTextRequest {
    aiConfig: AIConfig[]
    prompt: Prompt
    selectedResponseId: string
    conversationId: string
    client: string
    /** Agent (graph) to run the generation through; omitted/null = server default. */
    agentId?: string | null
    /** Project a brand-new conversation is created into; only read when conversationId is empty. */
    projectId?: string | null
    /** The request's own id: sent again with it, it is answered with the first one's replies. */
    generationId?: string
}

export interface GenerateTextStreamRequest {
    aiConfig: AIConfig
    prompt: Prompt
    selectedResponseId: string
    conversationId: string
    client: string
    /** Agent (graph) to run the generation through; omitted/null = server default. */
    agentId?: string | null
    /** Project a brand-new conversation is created into; only read when conversationId is empty. */
    projectId?: string | null
    /**
     * Set by the Regenerate button: the user message id of the turn being
     * regenerated, so the backend reuses that exact message instead of
     * creating a new one.
     */
    regenerateMessageId?: string
    /**
     * Client-generated id for this generation, usable with the cancel endpoint
     * from the moment the request is sent — the server's responseMessageId
     * only arrives in the response headers, too late for a Stop pressed while
     * the model is still "thinking". The same request sent again with it gets the first one's reply.
     */
    generationId?: string
    /**
     * How many vendor responses this turn has (one stream request each).
     * Memory learns once per turn, from all of them, after the last one.
     */
    turnResponseCount?: number
    /**
     * Try it in the agent editor: run [agentId] on the prompt without a
     * conversation, memory or usage. Needs agentId and no conversationId.
     */
    testRun?: boolean
}

export interface GenerateTextResponse {
    text: string
    aiVendor: string
    messageId: string
    conversationId: string
    inputTokens?: number | null
    outputTokens?: number | null
}
