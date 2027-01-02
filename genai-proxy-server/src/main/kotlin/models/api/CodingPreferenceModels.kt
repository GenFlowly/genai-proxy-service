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
    /** The MCP servers a coding agent may use here: connectors and local servers, none by default. */
    val mcpServers: List<McpServerRef> = emptyList(),
    /**
     * When it last changed, which the Build sync's last writer wins by; empty on one saved before
     * it was kept, whose [setAt] stands for it. Server-side only: the routes' shape is the runner
     * API contract's (runner-api/preference.response.json), and the sync carries it itself.
     */
    @kotlinx.serialization.Transient
    val updatedAt: String = "",
) {
    /** The time the sync compares: [updatedAt], or [setAt] for a preference saved before it. */
    val changedAt: String get() = updatedAt.ifBlank { setAt }
}

/** An MCP server a coding preference allows: kind "connector" (Settings → Connectors) or "local" (on the Mac). */
@Serializable
data class McpServerRef(val kind: String, val id: String)

/** [mcpServers] null keeps the ones already saved, so the Mac app's run dialog can save a level alone. */
@Serializable
data class SaveCodingPreferenceRequest(val level: String, val mcpServers: List<McpServerRef>? = null)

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
    /**
     * The MCP servers the coding agent may use: a connector as {kind, id, name} (its url and key
     * stay on our server), a local server as {kind, id, name, command, args, secretNames}.
     */
    val mcpServers: List<kotlinx.serialization.json.JsonObject> = emptyList(),
)

/** The instruction a turn was picked with, as a Coding agent step's job carries it: [text] is that version's, whole. */
@Serializable
data class CodingInstruction(
    val id: String,
    val name: String?,
    val version: String,
    val text: String,
)
