import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import {
    StoreCustomerVendorApiKeyRequest,
    StoreCustomerVendorApiKeyResponse,
    StoreCustomerVendorConfigRequest
} from "../models/storeCustomerVendorAPIKeys.models";


/**
 * Stores or updates a vendor API key.
 */
import { fetchWithRetry } from "../utils/apiUtils";
import { getAiPreferences, mergeAiPreferences } from '../stores/aiPreferencesStore'
import { queryClient } from '../queryClient'
import { TEXT_GEN_MODELS_QUERY_KEY } from '../hooks/queries/queryKeys'
import { serverMessageErrorFrom } from '../utils/serverMessage'
import { modelOf, startChange } from '../utils/changeOrder'
import { changeKey, KEEPS_KEY, vendorKey } from './keyChanges'
import { vendorKeyAad } from '../utils/credentialSealing'
import { forgetSealingKey, sealForAccount } from './keySealing'

/**
 * The key is sealed in this browser for the account and vendor, so the request never carries it
 * in plain text; in the Mac app it goes to the Mac as typed, which keeps or seals it itself.
 */
export async function storeCustomerVendorApiKey(
    token: string,
    payload: StoreCustomerVendorApiKeyRequest
): Promise<StoreCustomerVendorApiKeyResponse> {
    const row = vendorKey(payload.aiVendor)
    const result = await changeKey(token, row, [row], async ({ changes, replaces }) => {
        const sealed = await sealForAccount(token, payload.apiKey, customerId => vendorKeyAad(customerId, payload.aiVendor), 'keys')
        const body = sealed ? { aiVendor: payload.aiVendor, sealed } : payload
        const response = await fetchWithRetry(endpoints.storeCustomerVendorApiKey, {
            method: HttpMethod.POST,
            safeToRepeat: 'provider-key',
            changes,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ ...body, ...await replaces() }),
        })

        if (!response.ok) {
            forgetSealingKey()
            throw await serverMessageErrorFrom(response, `Failed to save key for ${payload.aiVendor}`)
        }

        return await response.json() as StoreCustomerVendorApiKeyResponse
    }, ({ apiKeyStatus }) => apiKeyStatus?.updateSuccessful ? apiKeyStatus.savedAt ?? null : KEEPS_KEY)
    // The model lists are key-scoped, so a new key makes them stale. Invalidated
    // here, never at the call site.
    if (result.apiKeyStatus?.updateSuccessful) {
        void queryClient.invalidateQueries({ queryKey: [TEXT_GEN_MODELS_QUERY_KEY] })
    }
    return result
}

/**
 * Stores the model + failover priority (1 = primary) that internal
 * generations (titles, personas, memory) use for a vendor. Requires a
 * stored API key for the vendor.
 */
export async function storeCustomerVendorConfig(
    token: string,
    payload: StoreCustomerVendorConfigRequest
): Promise<void> {
    const response = await fetchWithRetry(endpoints.storeCustomerVendorConfig, {
        method: HttpMethod.POST,
        safeToRepeat: 'provider-key',
        changes: startChange(modelOf(payload.aiVendor)),
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, `Failed to save config for ${payload.aiVendor}`)
    }

    // The server mirrors this config into preferredModels — write through to
    // the local preferences mirror here, with the successful call, so every
    // surface (sidebar AI-config widget, AIContext seeding) reflects it this
    // session without waiting for the next /onboard sync.
    const current = getAiPreferences()?.preferredModels ?? []
    const existing = current.find(m => m.aiVendor === payload.aiVendor)
    mergeAiPreferences({
        preferredModels: [
            ...current.filter(m => m.aiVendor !== payload.aiVendor),
            {
                ...existing,
                aiVendor: payload.aiVendor,
                model: payload.model,
                thinkingLevel: payload.thinkingLevel || undefined,
            },
        ],
    })
}
