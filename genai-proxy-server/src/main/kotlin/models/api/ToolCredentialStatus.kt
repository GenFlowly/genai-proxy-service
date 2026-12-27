package com.genflowly.models.api

import kotlinx.serialization.Serializable

@Serializable
data class ToolCredentialStatus(
    val toolType: String,
    val authType: String,
    val connected: Boolean,
    val connectedAt: String? = null,
    /** Plain non-secret per-tool config (e.g. WEB_SEARCH's
     * "max_searches_per_turn"). Null when the customer stored none. */
    val settings: Map<String, String>? = null,
    /** Where a connector's key may be sent; null for a key that has no list, and for a built-in tool's. */
    val addresses: List<String>? = null,
)
