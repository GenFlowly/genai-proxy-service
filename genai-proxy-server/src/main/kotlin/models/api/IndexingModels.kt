package com.genflowly.models.api

import kotlinx.serialization.Serializable

/** Whether items saved before the embedding model changed could be embedded again, and with which; null when not. */
@Serializable
data class OlderItemsResponse(val canEmbedAgain: Boolean, val model: String? = null, val vendor: String? = null)
