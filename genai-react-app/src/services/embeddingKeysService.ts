import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { fetchWithRetry } from '../utils/apiUtils'
import { APIKeyStatus } from '../models/storeCustomerVendorAPIKeys.models'
import { queryClient } from '../queryClient'
import { EMBEDDING_MODELS_QUERY_KEY, OLDER_ITEMS_QUERY_KEY } from '../hooks/queries/queryKeys'
import { serverMessageErrorFrom } from '../utils/serverMessage'
import { vendorKeyAad } from '../utils/credentialSealing'
import { changeKey, KEEPS_KEY, learnEmbeddingKeys, listKeys, NO_KEY, vendorKey } from './keyChanges'
import { forgetSealingKey, sealForAccount } from './keySealing'

// The probed embedding-model catalog is derived from which keys exist — any
// key change makes it stale, so mutations invalidate it here, never at the
// call site.
function invalidateEmbeddingModelsQuery(): void {
    void queryClient.invalidateQueries({ queryKey: [EMBEDDING_MODELS_QUERY_KEY] })
    void queryClient.invalidateQueries({ queryKey: [OLDER_ITEMS_QUERY_KEY] })
}

// Mirrors genai-proxy-server models/api/EmbeddingKeyModels.kt

/**
 * Providers a customer can bring an embedding API key for. OPENAI shares its
 * key with the text-generation vendor of the same name — one key serves both.
 * HUGGINGFACE is not an embedding provider: it is an optional Hugging Face Hub
 * token that authenticates tokenizer downloads for Voyage models. It shares
 * this credential flow but never appears in the model listings.
 */
export enum EmbeddingVendor {
    OPENAI = 'OPENAI',
    VOYAGE = 'VOYAGE',
    HUGGINGFACE = 'HUGGINGFACE',
}

export interface EmbeddingKeyStatus {
    vendor: EmbeddingVendor
    isAPIKeyValid: boolean
    status: APIKeyStatus
    updateSuccessful?: boolean
    /** Why the key was refused or can't be used, as a server message code */
    code?: string | null
    params?: Record<string, string> | null
    /** The version of the stored key; none without one, and from an older server */
    savedAt?: string | null
}

export interface GetEmbeddingKeysResponse {
    statuses: EmbeddingKeyStatus[]
}

export interface StoreEmbeddingKeyResponse {
    keyStatus: EmbeddingKeyStatus
}

export interface EmbeddingVendorModels {
    vendor: EmbeddingVendor
    models: string[]
}

/** Whether what was saved before the embedding model changed can be embedded again, and with which model. */
export interface OlderItems {
    canEmbedAgain: boolean
    model?: string | null
    vendor?: EmbeddingVendor | null
}

export interface GetEmbeddingModelsResponse {
    vendorModels: EmbeddingVendorModels[]
}

/** Key status for every embedding provider. */
export async function getEmbeddingKeys(token: string): Promise<GetEmbeddingKeysResponse> {
    return listKeys(async () => {
        const response = await fetchWithRetry(endpoints.getEmbeddingKeys, {
            method: HttpMethod.GET,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
        })

        if (!response.ok) {
            throw await serverMessageErrorFrom(response, 'Get embedding keys failed')
        }

        return (await response.json()) as GetEmbeddingKeysResponse
    }, ({ statuses }) => learnEmbeddingKeys(statuses ?? []))
}

export async function getOlderItems(token: string): Promise<OlderItems> {
    const response = await fetchWithRetry(endpoints.olderItems, {
        method: HttpMethod.GET,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Get older items failed')
    return (await response.json()) as OlderItems
}

/** Starts it on the server, once for each change of model; it goes on there by itself. */
export async function embedOlderItemsAgain(token: string): Promise<void> {
    const response = await fetchWithRetry(endpoints.embedOlderItemsAgain, {
        method: HttpMethod.POST,
        headers: { Authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Embed older items again failed')
}

/**
 * Embedding models the customer can pick as their default, per provider.
 * Providers without a stored API key are not listed.
 */
export async function getEmbeddingModels(token: string): Promise<GetEmbeddingModelsResponse> {
    const response = await fetchWithRetry(endpoints.getEmbeddingModels, {
        method: HttpMethod.GET,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Get embedding models failed')
    }

    return (await response.json()) as GetEmbeddingModelsResponse
}

/**
 * Validate and store one embedding provider's API key. The key is sealed in this browser for the
 * account and vendor, so the request never carries it in plain text; in the Mac app it goes to the
 * Mac as typed, which keeps or seals it itself.
 */
export async function storeEmbeddingKey(
    token: string,
    vendor: EmbeddingVendor,
    apiKey: string
): Promise<StoreEmbeddingKeyResponse> {
    const row = vendorKey(vendor)
    const result = await changeKey(token, row, [row], async ({ changes, replaces }) => {
        const sealed = await sealForAccount(token, apiKey, customerId => vendorKeyAad(customerId, vendor), 'keys')
        const response = await fetchWithRetry(endpoints.storeEmbeddingKey, {
            method: HttpMethod.POST,
            safeToRepeat: 'provider-key',
            changes,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ vendor, ...(sealed ? { sealed } : { apiKey }), ...await replaces() }),
        })

        if (!response.ok) {
            forgetSealingKey()
            throw await serverMessageErrorFrom(response, 'Store embedding key failed')
        }

        return (await response.json()) as StoreEmbeddingKeyResponse
    }, ({ keyStatus }) => keyStatus?.updateSuccessful ? keyStatus.savedAt ?? null : KEEPS_KEY)
    invalidateEmbeddingModelsQuery()
    return result
}

/**
 * Delete a stored embedding-page credential. The backend only allows
 * HUGGINGFACE — the OpenAI/Voyage keys are not deletable.
 */
export async function deleteEmbeddingKey(token: string, vendor: EmbeddingVendor): Promise<void> {
    const row = vendorKey(vendor)
    await changeKey(token, row, [row], async ({ changes, removes }) => {
        const response = await fetchWithRetry(endpoints.deleteEmbeddingKey(vendor, removes()), {
            method: HttpMethod.DELETE,
            safeToRepeat: 'provider-key',
            changes,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
        })

        if (!response.ok) {
            throw await serverMessageErrorFrom(response, 'Delete embedding key failed')
        }
    }, () => NO_KEY)

    invalidateEmbeddingModelsQuery()
}
