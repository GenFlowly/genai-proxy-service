package com.genflowly.models

import com.genflowly.models.AIVendor
import kotlinx.serialization.Serializable

import kotlinx.serialization.SerialName

@Serializable
data class StoreCustomerVendorApiKeyResponse(
    val apiKeyStatus: AIVendorAPIKeyStatus
)

@Serializable
enum class APIKeyStatus(val value: String) {
    @SerialName("API key is valid")
    VALID("API key is valid"),

    @SerialName("API key is not valid")
    INVALID("API key is not valid"),

    @SerialName("API Key is not set")
    NOT_SET("API Key is not set")
}

@Serializable
data class AIVendorAPIKeyStatus(
    val aiVendor: AIVendor,
    @Deprecated("Use status instead")
    val isAPIKeyValid: Boolean,
    val status: APIKeyStatus,
    val updateSuccessful: Boolean = false,
    // Customer-selected model and failover priority (1 = primary) for
    // internal generations (titles, personas, memory). Null until configured.
    val selectedModel: String? = null,
    val priority: Int? = null,
    // Stored default reasoning effort for this vendor; null = vendor default.
    val thinkingLevel: String? = null,
    /**
     * Why a key was refused, as a server message code (KEY_REJECTED,
     * KEY_VALIDATION_UNAVAILABLE) the apps translate, with its params. Never
     * the provider's own words: they can quote the key.
     */
    val code: String? = null,
    val params: Map<String, String>? = null,
    /** When the stored key was saved, as in [com.genflowly.models.api.ToolCredentialStatus]. Null without a key and in a refusal. */
    val savedAt: String? = null,
)