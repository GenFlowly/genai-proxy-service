import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { AIConfig } from '../context/AIContext'
import { fetchWithRetry } from "../utils/apiUtils";
import { mergeAiPreferences } from '../stores/aiPreferencesStore'
import { serverMessageText } from '../utils/serverMessage'

export interface SaveAIConfigPreferencesRequest {
    aiConfigPreferences: {
        preferredModels?: AIConfig[]
        /** Preferred conversation agent (graphId). Empty string clears it. */
        preferredAgentId?: string
        /** The Build page's Code agent (graphId). Empty string clears it. */
        preferredCodeAgentId?: string
        /** Legacy single default embedding model name (e.g. voyage-4-large). */
        embeddingModel?: string
        /** Default embedding model for conversation indexing. */
        embeddingModelConversations?: string
        /** Default embedding model for notes. */
        embeddingModelNotes?: string
        /** Memory switches; omitted ones keep their stored value. */
        memoryLearnFromChats?: boolean
        memoryLearnFromNotes?: boolean
        memoryUseInReplies?: boolean
        /** Whether new chats are indexed for search; omitted keeps the stored value. */
        indexChats?: boolean
        /** Context settings; omitted ones keep their stored value, out-of-range ones are refused. */
        contextSnapshotsEnabled?: boolean
        contextSummarizeAtPercent?: number
        contextTurnsPerSnapshot?: number
        contextSnapshotSize?: string
        contextRebuildEvery?: number
        /** The model snapshots run on; a blank model goes back to automatic. */
        contextSnapshotModel?: AIConfig
    }
    otherPreferences?: Record<string, string>
}

/** A save refused because another embedding model is already chosen and locked (HTTP 409). */
export class EmbeddingModelLockedError extends Error {
    constructor(message: string, readonly lockedModel: string) {
        super(message)
        this.name = 'EmbeddingModelLockedError'
    }
}

export async function saveAIConfigPreferences(
    token: string,
    payload: SaveAIConfigPreferencesRequest
): Promise<void> {
    const response = await fetchWithRetry(endpoints.saveAIConfig, {
        method: HttpMethod.POST,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
    })

    if (!response.ok) {
        // Surface the server's validation message (e.g. an unsupported embedding
        // model) so the caller's toast explains what to fix, not just the status.
        let serverError: string | undefined
        let lockedModel: string | undefined
        try {
            const body = await response.json()
            serverError = serverMessageText(body) || undefined
            lockedModel = body?.embeddingModel
        } catch {
            // No / invalid JSON body — fall back to the status line below.
        }
        if (response.status === 409 && lockedModel) {
            throw new EmbeddingModelLockedError(serverError || 'The embedding model is locked.', lockedModel)
        }
        throw new Error(
            serverError || `Failed to save AI config preferences: ${response.statusText}`
        )
    }

    // Write-through: the local preferences mirror updates HERE, together with
    // the successful API call — never at individual call sites, where it gets
    // forgotten (and then a reload paints the pre-save value).
    mergeAiPreferences(payload.aiConfigPreferences)
}
