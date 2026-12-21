/** What a platform key is for (genai-proxy-server `SystemKeyKind`). */
export type SystemKeyKind = 'LLM' | 'EMBEDDING' | 'VECTOR_DB' | 'CONNECTOR'

/** Who a platform key serves: PAYGO FREE customers use FREE or ANY keys, PAID ones PAID or ANY. */
export type SystemKeyTier = 'FREE' | 'PAID' | 'ANY'

/**
 * ACTIVE and RETIRING keys serve traffic, ACTIVE first. STANDBY is parked by an admin, INVALID was
 * rejected by the vendor, RETIRED is never used again and keeps its usage.
 */
export type SystemKeyStatus = 'ACTIVE' | 'STANDBY' | 'RETIRING' | 'RETIRED' | 'INVALID'

export interface SystemApiKeyUsageTotals {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    requestCount: number
    costUsd: number
}

/** A key's usage on the list: the last 30 UTC days and the UTC month so far, today included. */
export interface SystemApiKeyUsageSummary {
    last30Days: SystemApiKeyUsageTotals
    monthToDate: SystemApiKeyUsageTotals
}

/** A platform key as the admin API shows it: never the key, only its last four characters. Times are UTC ISO-8601. */
export interface SystemApiKey {
    keyId: string
    kind: SystemKeyKind
    /** The provider id, lowercase (openai, anthropic, voyage, ...). */
    aiVendor: string
    label: string
    keyLast4: string
    tier: SystemKeyTier
    status: SystemKeyStatus
    lockedModel?: string | null
    /** When a RETIRING key retires, or a RETIRED one did. */
    retireAt?: string | null
    validatedAt?: string | null
    lastUsedAt?: string | null
    invalidAt?: string | null
    invalidReason?: string | null
    createdAt?: string | null
    /** The admin's customer id. */
    createdBy?: string | null
    updatedAt?: string | null
    updatedBy?: string | null
    /** On the list only; absent when the usage could not be read. */
    usage?: SystemApiKeyUsageSummary | null
    /** VECTOR_DB: the cluster endpoint's host with its middle elided; the endpoint itself never leaves the proxy. */
    endpointHint?: string | null
    /** VECTOR_DB: customers whose vectors live on the cluster. */
    assignedCustomers?: number | null
    /** VECTOR_DB: collections and rows the daily keep-alive (or a validation) last counted, and when. */
    collectionCount?: number | null
    rowCount?: number | null
    capacityCheckedAt?: string | null
}

export interface SystemApiKeyVendorGroup {
    aiVendor: string
    keys: SystemApiKey[]
}

export interface SystemApiKeyKindGroup {
    kind: SystemKeyKind
    vendors: SystemApiKeyVendorGroup[]
}

/** GET /admin/system-api-keys?kind=: the kind's keys grouped by vendor. */
export interface SystemApiKeyListResponse {
    kinds: SystemApiKeyKindGroup[]
}

/** POST /admin/system-api-keys. The key (and a cluster's endpoint) travel only in this body. */
export interface CreateSystemApiKeyRequest {
    kind: SystemKeyKind
    aiVendor: string
    /** A VECTOR_DB cluster's token. */
    apiKey: string
    label?: string
    tier: SystemKeyTier
    lockedModel?: string
    /** VECTOR_DB only: the cluster's https endpoint. */
    endpoint?: string
}

/** PATCH /admin/system-api-keys/{keyId}: only the fields present change; `lockedModel: null` removes the lock. */
export interface PatchSystemApiKeyRequest {
    label?: string
    tier?: SystemKeyTier
    lockedModel?: string | null
    status?: 'ACTIVE' | 'STANDBY'
}

export interface RotateSystemApiKeyRequest {
    apiKey: string
    /** Days the replaced key keeps serving as RETIRING; 0 retires it at once. */
    graceDays: number
}

export interface RotateSystemApiKeyResponse {
    /** The new ACTIVE key. */
    key: SystemApiKey
    /** The key it replaced: RETIRING until the grace period ends, or RETIRED. */
    previous: SystemApiKey
}

export interface RetireSystemApiKeyRequest {
    /** RETIRED at once instead of RETIRING for the grace period. */
    now?: boolean
    graceDays?: number
}

export interface ValidateSystemApiKeyResponse {
    key: SystemApiKey
    valid: boolean
    /** The vendor's reason when it rejected the key. */
    detail?: string | null
}

export interface SystemApiKeyUsageDay {
    date: string
    totals: SystemApiKeyUsageTotals
}

export interface SystemApiKeyModelUsage {
    model: string
    totals: SystemApiKeyUsageTotals
}

/** GET /admin/system-api-keys/{keyId}/usage: one row per UTC day of the window, oldest first, zeros included. */
export interface SystemApiKeyUsageResponse {
    keyId: string
    days: number
    from: string
    to: string
    totals: SystemApiKeyUsageTotals
    daily: SystemApiKeyUsageDay[]
    byModel: SystemApiKeyModelUsage[]
}

/** GET /admin/system-api-keys/models: a vendor's models, listed through one of its active LLM keys. */
export interface SystemVendorModelsResponse {
    aiVendor: string
    models: string[]
}

/** One model of GET /providers, the catalog an LLM key's lock is checked against. */
export interface ProviderModel {
    name: string
}

export interface ProviderInfo {
    id: string
    displayName: string
    native: boolean
    models: ProviderModel[]
}

export interface ProviderCatalogResponse {
    providers: ProviderInfo[]
}
