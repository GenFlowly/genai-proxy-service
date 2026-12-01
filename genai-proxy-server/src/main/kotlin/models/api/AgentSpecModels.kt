package com.genflowly.models.api

import kotlinx.serialization.Serializable

/** An agent spec's text, YAML or JSON; [format] is "yaml" or "json" (read from the text when left out). */
@Serializable
data class AgentSpecRequest(
    val spec: String,
    val format: String? = null,
)

/** The imported agent, and the helpers and instructions the import created or found in the account. */
@Serializable
data class ImportAgentResponse(
    val agent: AgentResponse,
    val helpersCreated: List<String>,
    val helpersReused: List<String>,
    val instructionsCreated: List<String>,
    val instructionsReused: List<String>,
)
