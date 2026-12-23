package com.genflowly.models

/**
 * One usable customer AI provider: a vendor the customer has a stored key
 * for, or a platform key, with the model and failover priority (1 =
 * primary). No key material: the retrieval server reads the key by
 * customer id or [platformKeyId] (UA-508).
 */
data class CustomerAIProviderConfig(
    val aiVendor: AIVendor,
    val model: String,
    val priority: Int,
    /**
     * True when the run is on one of OUR platform keys rather than the
     * customer's own. Durable request-agent execution is disabled for these:
     * the retrieval server resolves credentials from CustomerVendorApiKeys by
     * customer_id, which only holds customer keys.
     */
    val systemKey: Boolean = false,
    /** The SystemApiKeys row the run is on, when [systemKey]. */
    val platformKeyId: String? = null,
) {
    override fun toString(): String =
        "CustomerAIProviderConfig(aiVendor=$aiVendor, model=$model, priority=$priority, systemKey=$systemKey, platformKeyId=$platformKeyId)"
}

/**
 * The customer's primary AI provider, the one background tasks run on (see
 * CustomerCredentialsService.getPrimaryProvider). No key material: the
 * retrieval server reads the customer's key for [aiVendor] (UA-508).
 */
data class PrimaryAIProvider(
    val aiVendor: AIVendor,
    /** The model the customer picked for this vendor; null when they never picked one. */
    val chatModel: String?
)
