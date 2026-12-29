export interface StoreCustomerVendorApiKeyRequest {
    aiVendor: string
    apiKey: string
}

export enum APIKeyStatus {
    VALID = "API key is valid",
    INVALID = "API key is not valid",
    NOT_SET = "API Key is not set"
}

export interface AIVendorAPIKeyStatus {
    aiVendor: string
    /** @deprecated Use status instead */
    isAPIKeyValid: boolean
    status: APIKeyStatus
    updateSuccessful: boolean
    /** Model internal generations (titles, personas, memory) use for this vendor */
    selectedModel?: string | null
    /** Failover priority for internal generations (1 = primary) */
    priority?: number | null
    /** Stored default reasoning effort for this vendor (none|low|medium|high); null = vendor default */
    thinkingLevel?: string | null
    /** Why the key was refused, as a server message code (KEY_REJECTED, KEY_VALIDATION_UNAVAILABLE) */
    code?: string | null
    params?: Record<string, string> | null
    /** The version of the stored key; none without one, and from an older server */
    savedAt?: string | null
}

export interface StoreCustomerVendorApiKeyResponse {
    apiKeyStatus: AIVendorAPIKeyStatus
}

export interface StoreCustomerVendorConfigRequest {
    aiVendor: string
    model: string
    priority: number
    /** Default reasoning effort for the vendor ('' / undefined = vendor default) */
    thinkingLevel?: string
}
