package com.genflowly.models

import com.genflowly.models.api.SealedCredential
import kotlinx.serialization.Serializable

@Serializable
data class StoreCustomerVendorApiKeyRequest(
    val aiVendor: String,
    /** The key as typed; older clients send it. Never both this and [sealed]. */
    val apiKey: String? = null,
    /** The key sealed on the device (UA-635), AAD `gfy-vendor-key:v1\n{customerId}\n{aiVendor}` over the key text. */
    val sealed: SealedCredential? = null,
    /** As in [com.genflowly.models.api.StoreToolCredentialsRequest]. */
    val knownSavedAt: String? = null,
)

/**
 * Customer's model + failover priority (1 = primary) for a vendor they have a
 * stored key for. Used by internal generations (titles, personas, memory).
 */
@Serializable
data class StoreCustomerVendorConfigRequest(
    val aiVendor: String,
    val model: String,
    val priority: Int,
    /** Default reasoning effort for this vendor ("none"|"low"|"medium"|"high"; null/blank = vendor default). */
    val thinkingLevel: String? = null
)