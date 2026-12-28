import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { AIConfig } from '../context/AIContext'
import { fetchWithRetry } from "../utils/apiUtils";
import { getAiPreferences, mergeAiPreferences } from '../stores/aiPreferencesStore'
import { serverMessageErrorWith, serverMessageOf } from '../utils/serverMessage'
import { ModelsGaveWayError, isReplaced, modelOf, preferenceOf, startChange } from '../utils/changeOrder'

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
        /** Default embedding model for notes. */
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

/** The providers whose model a save sets. They are all set at once, so also those that a provider's own page sets. */
function vendorsOf({ preferredModels }: SaveAIConfigPreferencesRequest['aiConfigPreferences']): string[] {
    return preferredModels ? [...preferredModels, ...(getAiPreferences()?.preferredModels ?? [])].map(({ aiVendor }) => aiVendor) : []
}

export async function saveAIConfigPreferences(
    token: string,
    payload: SaveAIConfigPreferencesRequest
): Promise<void> {
    const vendors = vendorsOf(payload.aiConfigPreferences)
    const changes = startChange(...Object.keys(payload.aiConfigPreferences).map(preferenceOf), ...vendors.map(modelOf))
    const response = await fetchWithRetry(endpoints.saveAIConfig, {
        method: HttpMethod.POST,
        safeToRepeat: 'setting',
        changes,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
    }).catch(error => {
        const replaced = changes.replaced()
        const vendor = vendors.find(one => replaced.includes(modelOf(one)))
        throw isReplaced(error) && vendor && !replaced.includes(preferenceOf('preferredModels')) ? new ModelsGaveWayError(vendor) : error
    })

    if (!response.ok) {
        const body = await serverMessageOf(response)
        const error = serverMessageErrorWith(body, response, 'Failed to save AI config preferences')
        const lockedModel = (body as { embeddingModel?: string } | null)?.embeddingModel
        if (response.status === 409 && lockedModel) throw new EmbeddingModelLockedError(error.message, lockedModel)
        throw error
    }

    // Write-through: the local preferences mirror updates HERE, together with
    // the successful API call — never at individual call sites, where it gets
    // forgotten (and then a reload paints the pre-save value).
    mergeAiPreferences(payload.aiConfigPreferences)
}
