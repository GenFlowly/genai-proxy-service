package com.genflowly.models.api

import kotlinx.serialization.Serializable

/**
 * What a coding agent may do, from least to most. A step's optional maximum
 * caps the level a preference gives; the Mac app asks when there is none.
 */
enum class CodingLevel(val code: String) {
    READ("read"),
    EDIT("edit"),
    EDIT_AND_RUN("edit_and_run");

    companion object {
        fun fromCode(code: String?): CodingLevel? = entries.firstOrNull { it.code == code }
    }
}

/** Where a coding preference is saved: a chat, a project, or an agent (for its Try it runs). */
enum class CodingScope(val code: String) {
    CHAT("chat"),
    PROJECT("project"),
    AGENT("agent");

    fun key(id: String) = "$code#$id"

    companion object {
        fun fromCode(code: String?): CodingScope? = entries.firstOrNull { it.code == code }
    }
}

/** One saved coding preference. [name] is the chat's title, the project's or the agent's name, when it still has one. */
@Serializable
data class CodingPreference(
    val scope: String,
    val id: String,
    val level: String,
    val setBy: String,
    val setAt: String,
    val name: String? = null,
)

@Serializable
data class SaveCodingPreferenceRequest(val level: String)

@Serializable
data class GetCodingPreferencesResponse(val preferences: List<CodingPreference>)

/**
 * The level a run's Coding agent steps start from, and where it came from: "chat", "project",
 * "agent", or "none" (nothing saved, so the Mac app asks). The step's maximum caps it later
 * (source "step"). The ids say where the Mac app saves an answer.
 */
@Serializable
data class ResolvedCodingPreference(
    val level: String?,
    val source: String,
    val conversationId: String? = null,
    val projectId: String? = null,
    val agentId: String? = null,
)
