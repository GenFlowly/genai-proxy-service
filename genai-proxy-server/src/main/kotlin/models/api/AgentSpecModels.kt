package com.genflowly.models.api

import kotlinx.serialization.Serializable

/**
 * An agent spec's text, YAML or JSON; [format] is "yaml" or "json" (read
 * from the text when left out). An editor passes [stepIds], the node each
 * step id stood for, to get a valid spec back as its graph.
 */
@Serializable
data class AgentSpecRequest(
    val spec: String,
    val format: String? = null,
    val stepIds: Map<String, String>? = null,
)

/** A step of an agent as the editor holds it. */
@Serializable
data class EditorGraphNode(
    val nodeId: String,
    val nodeType: String,
    val name: String,
    val config: String = "{}",
)

/**
 * An agent as the editor holds it, saved or not; node ids may be the
 * editor's "new-n". It is also what an agent version keeps.
 */
@Serializable
data class EditorGraph(
    val name: String,
    val category: String? = null,
    val maxIterations: Int = 10,
    /** The agent's name for the person's message; null reads "Prompt". */
    val inputName: String? = null,
    val entryPoint: String,
    val edges: String,
    val nodes: List<EditorGraphNode>,
    /** The Graph view's canvas positions ({"positions":{...}}). */
    val layout: String? = null,
)

/** POST /api/v1/agents/check: an editor's graph to check, saved or not. */
@Serializable
data class AgentDraftCheckRequest(
    val graph: EditorGraph,
)

/** POST /api/v1/agents/spec: an editor's graph to show as a spec. */
@Serializable
data class AgentSpecRenderRequest(
    val graph: EditorGraph,
    val format: String = "yaml",
)

/** The spec text, and the node each step id stands for ("<step>#tools" for a step's tool loop). */
@Serializable
data class AgentSpecRenderResponse(
    val spec: String,
    val stepIds: Map<String, String>,
)

/** The check of a spec; with the editor's step ids, a valid spec also comes back as its graph. */
@Serializable
data class AgentSpecCheckResponse(
    val valid: Boolean,
    val issues: List<ValidationIssue>,
    val readableKeys: Map<String, List<ReadableKey>>,
    val graph: EditorGraph? = null,
    /** Worth a look but no reason to refuse the spec. */
    val warnings: List<ValidationIssue> = emptyList(),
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
