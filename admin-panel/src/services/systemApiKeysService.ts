import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import {
    CreateSystemApiKeyRequest,
    PatchSystemApiKeyRequest,
    ProviderCatalogResponse,
    RetireSystemApiKeyRequest,
    RotateSystemApiKeyRequest,
    RotateSystemApiKeyResponse,
    SystemApiKey,
    SystemApiKeyListResponse,
    SystemApiKeyUsageResponse,
    SystemKeyKind,
    SystemVendorModelsResponse,
    ValidateSystemApiKeyResponse,
} from '../models/systemApiKeys.models'

/** The platform keys of [kind], grouped by vendor, each with its 30-day and month-to-date usage. */
export function listSystemApiKeys(kind: SystemKeyKind): Promise<SystemApiKeyListResponse> {
    return apiFetch<SystemApiKeyListResponse>(endpoints.systemApiKeysOfKind(kind))
}

/**
 * Checks the key with its vendor, then stores it ACTIVE. The key travels only in this request's
 * body; the panel never keeps, logs or caches it.
 */
export function createSystemApiKey(payload: CreateSystemApiKeyRequest): Promise<SystemApiKey> {
    return apiFetch<SystemApiKey>(endpoints.systemApiKeys, { method: 'POST', body: payload })
}

export function patchSystemApiKey(keyId: string, patch: PatchSystemApiKeyRequest): Promise<SystemApiKey> {
    return apiFetch<SystemApiKey>(endpoints.systemApiKey(keyId), { method: 'PATCH', body: patch })
}

export function validateSystemApiKey(keyId: string): Promise<ValidateSystemApiKeyResponse> {
    return apiFetch<ValidateSystemApiKeyResponse>(endpoints.systemApiKeyAction(keyId, 'validate'), { method: 'POST' })
}

/** Replaces [keyId] with a new key, which travels only in this request's body. */
export function rotateSystemApiKey(keyId: string, payload: RotateSystemApiKeyRequest): Promise<RotateSystemApiKeyResponse> {
    return apiFetch<RotateSystemApiKeyResponse>(endpoints.systemApiKeyAction(keyId, 'rotate'), { method: 'POST', body: payload })
}

export function retireSystemApiKey(keyId: string, payload: RetireSystemApiKeyRequest = {}): Promise<SystemApiKey> {
    return apiFetch<SystemApiKey>(endpoints.systemApiKeyAction(keyId, 'retire'), { method: 'POST', body: payload })
}

export function getSystemApiKeyUsage(keyId: string, days: number): Promise<SystemApiKeyUsageResponse> {
    return apiFetch<SystemApiKeyUsageResponse>(endpoints.systemApiKeyUsage(keyId, days))
}

/** A vendor's models through one of its active LLM keys (the agent editor's model field). */
export function getSystemVendorModels(aiVendor: string): Promise<SystemVendorModelsResponse> {
    return apiFetch<SystemVendorModelsResponse>(endpoints.systemApiKeyModels(aiVendor))
}

/** The provider catalog with each vendor's chat models: what an LLM key's lock must name. */
export function getProviderCatalog(): Promise<ProviderCatalogResponse> {
    return apiFetch<ProviderCatalogResponse>(endpoints.providers)
}
