import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import {
    GetSystemVendorApiKeyStatusListResponse,
    StoreSystemVendorApiKeyRequest,
    StoreSystemVendorApiKeyResponse,
    StoreSystemVendorConfigRequest,
    SystemVendorModelsResponse,
} from '../models/systemApiKeys.models'

export function getSystemApiKeyStatuses(): Promise<GetSystemVendorApiKeyStatusListResponse> {
    return apiFetch<GetSystemVendorApiKeyStatusListResponse>(endpoints.systemApiKeys)
}

/** The key travels only in this request's body; it is never kept, logged or cached by the panel. */
export function storeSystemApiKey(payload: StoreSystemVendorApiKeyRequest): Promise<StoreSystemVendorApiKeyResponse> {
    return apiFetch<StoreSystemVendorApiKeyResponse>(endpoints.systemApiKeys, { method: 'POST', body: payload })
}

export function getSystemVendorModels(aiVendor: string): Promise<SystemVendorModelsResponse> {
    return apiFetch<SystemVendorModelsResponse>(endpoints.systemApiKeyModels(aiVendor))
}

export async function storeSystemVendorConfig(payload: StoreSystemVendorConfigRequest): Promise<void> {
    await apiFetch(endpoints.systemApiKeyConfig, { method: 'POST', body: payload })
}

export async function deleteSystemApiKey(aiVendor: string): Promise<void> {
    await apiFetch(endpoints.systemApiKey(aiVendor), { method: 'DELETE' })
}
