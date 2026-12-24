import type { AIConfigPreferences } from '../stores/aiPreferencesStore'
import { EmbeddingVendor, EmbeddingVendorModels } from '../services/embeddingKeysService'

/**
 * The customer's one chosen embedding model (the server answers its single
 * field, folding what older apps saved per category into it). Null when none
 * is chosen yet: the model then follows the embedding key.
 */
export function chosenEmbeddingModel(preferences: Partial<AIConfigPreferences> | null | undefined): string | null {
    return preferences?.embeddingModel?.trim() || null
}

/** voyage-* → Voyage, text-embedding-* → OpenAI, else null. */
export function embeddingVendorFor(model: string | null | undefined): EmbeddingVendor | null {
    if (!model) return null
    if (model.startsWith('voyage')) return EmbeddingVendor.VOYAGE
    if (model.startsWith('text-embedding')) return EmbeddingVendor.OPENAI
    return null
}

/**
 * Whether a locked model can no longer be used, by the same rules the server
 * uses to allow a fresh choice: its name belongs to no known vendor, or its
 * vendor's key works but no longer lists it. A vendor missing from the list
 * (no key, or a key that can't embed) keeps the lock.
 */
export function isEmbeddingModelUnusable(model: string, vendorModels: EmbeddingVendorModels[]): boolean {
    const vendor = embeddingVendorFor(model)
    if (!vendor) return true
    const listed = vendorModels.find(entry => entry.vendor === vendor)
    return !!listed && !listed.models.includes(model)
}
