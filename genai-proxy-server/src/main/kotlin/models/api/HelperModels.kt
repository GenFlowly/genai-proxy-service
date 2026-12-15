package com.genflowly.models.api

import kotlinx.serialization.Serializable

/**
 * A helper from the account's helper library: a subagent profile any of the
 * account's agents may call through spawn_agent (an LLM step lists the
 * helperIds it may call). Built-ins (general, Reviewer) are System rows every
 * account sees and none can change.
 */
@Serializable
data class Helper(
    val id: String,
    val name: String,
    /** When to use it: the calling agent reads this to decide. */
    val description: String = "",
    /** Inline instruction; [instructionId] wins when both are set. */
    val prompt: String? = null,
    val instructionId: String? = null,
    val instructionVersion: Int? = null,
    /** Vendor the helper runs on (null: the calling agent's); needs [model] when set. */
    val vendor: String? = null,
    val model: String? = null,
    val tools: List<String> = emptyList(),
    val maxRounds: Int? = null,
    val maxTurnTokens: Int? = null,
    val builtIn: Boolean = false,
    val createdAt: String? = null,
    val updatedAt: String? = null,
    /** The caller's agents whose LLM steps list this helper. */
    val usedBy: List<HelperUsage> = emptyList(),
)

@Serializable
data class HelperUsage(val agentId: String, val name: String)

@Serializable
data class GetHelpersResponse(val helpers: List<Helper>)

/** Create/update body; the id is server-generated on create. */
@Serializable
data class UpsertHelperRequest(
    val name: String,
    val description: String = "",
    val prompt: String? = null,
    val instructionId: String? = null,
    val instructionVersion: Int? = null,
    val vendor: String? = null,
    val model: String? = null,
    val tools: List<String> = emptyList(),
    val maxRounds: Int? = null,
    val maxTurnTokens: Int? = null,
)

/** 409 body: the helper is still used by these agents. [code] and [params] name [error] for the
 *  apps to translate, as in [ErrorResponse]. */
@Serializable
data class HelperInUseResponse(
    val error: String,
    val usedBy: List<HelperUsage>,
    val code: String? = null,
    val params: Map<String, String>? = null,
)
