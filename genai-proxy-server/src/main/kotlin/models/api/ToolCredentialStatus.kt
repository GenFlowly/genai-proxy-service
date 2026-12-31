package com.genflowly.models.api

import kotlinx.serialization.Serializable

@Serializable
data class ToolCredentialStatus(
    val toolType: String,
    val authType: String,
    /** Whether a key is stored that works: false also for a connector's key that goes to the address of
     * none of the connectors and tools that use it, so it has to be typed again. The key itself is still
     * there, and [addresses] says where it goes. */
    val connected: Boolean,
    val connectedAt: String? = null,
    /** Plain non-secret per-tool config (e.g. WEB_SEARCH's
     * "max_searches_per_turn"). Null when the customer stored none. */
    val settings: Map<String, String>? = null,
    /** Where a connector's key may be sent; null for a key that has no list, and for a built-in tool's. */
    val addresses: List<String>? = null,
    /** When the stored key was saved, which names it in [StoreToolCredentialsRequest.knownSavedAt]: only another key changes it.
     * Null without a key. */
    val savedAt: String? = null,
)
