package com.genflowly.models

import com.genflowly.models.api.SealedCredential
import kotlinx.serialization.Serializable

/**
 * The connection as typed ([endpoint] and [token]; older clients), or [sealed] on the device
 * (UA-635): one blob over the JSON document `{"endpoint","token"}` with the AAD
 * `gfy-vectordb:v1\n{customerId}\n{vendor}`. Never both.
 */
@Serializable
data class StoreCustomerVectorDBConfigRequest(
    val vendor: String,
    val endpoint: String? = null,
    val token: String? = null,
    val sealed: SealedCredential? = null,
    /** As in [com.genflowly.models.api.StoreToolCredentialsRequest]. */
    val knownSavedAt: String? = null,
)

@Serializable
enum class VectorDBConfigStatusValue(val value: String) {
    PRESENT("PRESENT"),
    NOT_SET("NOT_SET")
}

@Serializable
data class VectorDBConfigStatus(
    val vendor: String,
    val isConfigValid: Boolean,
    val status: VectorDBConfigStatusValue,
    val updateSuccessful: Boolean,
    /** When the stored connection was saved, as in [com.genflowly.models.api.ToolCredentialStatus]. */
    val savedAt: String? = null,
)

@Serializable
data class StoreCustomerVectorDBConfigResponse(
    val configStatus: VectorDBConfigStatus
)
