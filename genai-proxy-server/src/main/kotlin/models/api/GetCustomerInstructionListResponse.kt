package com.genflowly.models.api

import kotlinx.serialization.Serializable

@Serializable
data class GetCustomerInstructionListResponse(
    val instructions: List<InstructionResponse>,
    /** How the search ran: hybrid, semantic_only or keyword_only. Null for a list, and where the engine does not say. */
    val mode: String? = null,
    /** The code of a message about how it ran (SEARCH_KEYWORD_ONLY); null when there is nothing to say. */
    val notice: String? = null,
)
