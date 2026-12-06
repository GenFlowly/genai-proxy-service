package com.genflowly.models.api

import kotlinx.serialization.Serializable

/**
 * Patch for a single node within an agent edit request.
 * [nodeId] is required to identify the target node.
 * Only [name] and [config] are editable; nodeType is intentionally absent
 * because changing node type rewires the LangGraph runtime function and can
 * silently break state contracts.
 */
@Serializable
data class UpdateAgentNodePatch(
    val nodeId: String,
    val name: String? = null,
    val config: String? = null,
)

/**
 * A node created as part of an agent edit. [tempId] is a client-chosen
 * placeholder (e.g. "new-1") that may be referenced from [UpdateAgentRequest.edges],
 * [UpdateAgentRequest.entryPoint], and [UpdateAgentRequest.layout]; the server
 * generates the real nodeId and substitutes it everywhere before validating.
 */
@Serializable
data class NewAgentNode(
    val tempId: String,
    val nodeType: String,
    val name: String,
    val config: String = "{}",
)

/**
 * Request body for PUT /api/v1/agents/{graphId}.
 *
 * All fields are optional (partial / PATCH-style update).
 * Fields absent from the body retain their current DDB values.
 *
 * Structural validation is enforced server-side before any write:
 *  - entryPoint must be present in the existing nodeIds list.
 *  - All edge from/to references must be existing nodeIds or "__end__".
 *  - Cycles are rejected, except the generator↔TOOL_EXECUTOR tool_route loop.
 *  - maxIterations must be in [1, 100].
 */
@Serializable
data class UpdateAgentRequest(
    /** Rename the agent. Must be non-blank if provided. */
    val name: String? = null,

    /** Toggle the default flag. Cannot set to false if this is the customer's only graph. */
    val isDefault: Boolean? = null,

    /** Max rounds of each tool-calling step; the last round answers without tools. Must be 1–100 if provided. */
    val maxIterations: Int? = null,

    /** Must be a nodeId that exists in the graph's current nodeIds list. */
    val entryPoint: String? = null,

    /**
     * Full replacement of the edges JSON blob.
     * Expected shape mirrors the retrieval-server schema:
     * {
     *   "edges": [{"from": "<nodeId>", "to": "<nodeId|__end__>"}],
     *   "conditional_edges": [{
     *     "from": "<nodeId>",
     *     "condition_key": "<RetrievalState field>",
     *     "condition_type": "bool|list_empty",
     *     "routes": {"true": "<nodeId|__end__>", "false": "<nodeId|__end__>"}
     *   }]
     * }
     */
    val edges: String? = null,

    /** Per-node patches. Only nodes listed here are updated; others are untouched. */
    val nodes: List<UpdateAgentNodePatch>? = null,

    /**
     * Nodes to create and attach to this graph. Their tempIds may appear in
     * [edges], [entryPoint], and [layout]; the server substitutes the generated
     * real nodeIds before validation.
     */
    val addNodes: List<NewAgentNode>? = null,

    /** Nodes to detach from this graph and soft-delete. */
    val removeNodeIds: List<String>? = null,

    /**
     * Full replacement of the editor canvas layout JSON:
     * {"positions":{"<nodeId>":{"x":n,"y":n},"__end__":{"x":n,"y":n}}}
     * Presentational only — never read by the graph runtime.
     */
    val layout: String? = null,

    /** The agent's name for the person's message; null keeps it, blank clears it (it reads "Prompt" again). */
    val inputName: String? = null,

    /** [com.genflowly.models.AgentCategory] name; null keeps the current value. */
    val category: String? = null,
)
