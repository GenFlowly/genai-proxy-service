package com.genflowly.models.api

import kotlinx.serialization.Serializable

/**
 * A single node within an agent graph, fully hydrated from DDB.
 */
@Serializable
data class AgentNodeResponse(
    val nodeId: String,
    val nodeType: String,
    val name: String,
    val config: String,
    /** Display name of the instruction referenced by config.instruction_id, when present and resolvable. */
    val instructionName: String? = null,
)

/**
 * A customer's agent — a graph with its nodes fully hydrated (not just IDs).
 */
@Serializable
data class AgentResponse(
    val graphId: String,
    val name: String,
    val isDefault: Boolean,
    val entryPoint: String,
    val maxIterations: Int,
    val edges: String,
    val nodes: List<AgentNodeResponse>,
    /** Editor canvas layout JSON ({"positions":{...}}); null when never saved from the editor. */
    val layout: String? = null,
    /** The agent's name for the person's message; null reads "Prompt". */
    val inputName: String? = null,
    /**
     * True when this is an admin-published System-owned agent, visible to every
     * customer read-only. Customers edit one by forking it explicitly
     * (POST /agents/{graphId}/fork); direct edits are rejected with 403.
     */
    val isSystem: Boolean = false,
    /**
     * Non-null when this graph backs an internal request flow (RequestAgentMap):
     * e.g. CONVERSATION_TITLE, NOTE_TITLE, INSTRUCTION_PERSONA, MEMORY_EXTRACTION.
     * Pickers for conversation agents should exclude these.
     */
    val requestType: String? = null,
    /**
     * [com.genflowly.models.AgentCategory] name. Always resolved server-side:
     * CODE for an agent with a Coding agent step, else the stored attribute
     * when present, else derived from the request-agent map, else CONVERSATION.
     */
    val category: String = "CONVERSATION",
    val createdAt: String? = null,
    val updatedAt: String? = null,
    /** The published version: what chats run. */
    val version: Int = 1,
    /** Chat turns that ran this agent (test runs don't count); 0 for agents from before counting. */
    val usageCount: Long = 0,
    /** When a chat turn last ran this agent (UTC ISO-8601); null when none has. */
    val lastUsedAt: String? = null,
    /** A System agent imported from a bundled template, for accounts to start from (Use template). */
    val isTemplate: Boolean = false,
)

/**
 * Top-level response for GET /api/v1/agents.
 */
@Serializable
data class GetCustomerAgentsResponse(
    val agents: List<AgentResponse>,
)
