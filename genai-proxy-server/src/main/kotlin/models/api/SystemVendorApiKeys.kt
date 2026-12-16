package com.genflowly.models

import com.genflowly.models.AIVendor
import kotlinx.serialization.Serializable

@Serializable
data class StoreSystemVendorApiKeyRequest(
    val aiVendor: String,
    val apiKey: String
) {
    override fun toString(): String = "StoreSystemVendorApiKeyRequest(aiVendor=$aiVendor, apiKey=***)"
}

@Serializable
data class StoreSystemVendorApiKeyResponse(
    val apiKeyStatus: AIVendorAPIKeyStatus
)

/**
 * Per-vendor LLM key status plus the model and priority the old System API
 * keys page saved, which nothing reads any more. Key material is never included.
 */
@Serializable
data class SystemVendorApiKeyInfo(
    val aiVendor: AIVendor,
    val isAPIKeyValid: Boolean,
    val status: APIKeyStatus,
    val selectedModel: String? = null,
    val priority: Int? = null
)

@Serializable
data class SystemVendorModelsResponse(
    val aiVendor: AIVendor,
    val models: List<String>
)

@Serializable
data class StoreSystemVendorConfigRequest(
    val aiVendor: String,
    val model: String,
    val priority: Int
)
