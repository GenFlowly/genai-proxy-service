package com.genflowly.models.api

import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import kotlinx.serialization.Serializable
import com.genflowly.models.GenerateTextResponse
import com.genflowly.models.Prompt

@Serializable
data class GetConversationResponse(
    val promptAndResponseList: List<PromptAndResponse>,
    val title: String? = null,
    /** Caller's role on this conversation: OWNER, EDIT, or VIEW. */
    val role: ShareRole = ShareRole.OWNER,
    /** Whole-conversation usage + exact cost, one entry per AI vendor that responded. */
    val vendorTotals: List<VendorUsageTotals> = emptyList(),
    /**
     * Set when a durable agent run is currently generating this conversation's
     * reply (DURABLE_AGENTS_DBOS_PLAN §5.8). A reloading client reattaches to
     * GET /runs/{pendingRunId}/stream to resume watching the in-flight response.
     */
    val pendingRunId: String? = null,
    val space: Space = Space.CHAT,
    /**
     * A build conversation asked for outside the Mac app: only its title,
     * space and the caller's role come back, never its messages.
     */
    val contentWithheld: Boolean = false,
    /** What lies before these turns; absent when they are the whole conversation, or its start. */
    val older: OlderTurns? = null,
)

/** The turns of a conversation that lie before a page of it. */
@Serializable
data class OlderTurns(
    /** Names the page before this one, for `cursor`; only the server reads it. */
    val cursor: String,
    /** How many turns lie before: the page's first one is number `turns` + 1. */
    val turns: Int,
    /** The caller's own tokens and cost in those turns, a row per vendor. */
    val usage: List<VendorUsageTotals> = emptyList(),
    /** The last instruction the caller used in those turns. */
    val instruction: InstructionRef? = null,
)

@Serializable
data class InstructionRef(val instructionId: String, val instructionVersion: String)

/** A conversation's turns as one line each, oldest first: all of them, or a page of them. */
@Serializable
data class ConversationOutlineResponse(
    val turns: List<OutlineTurn>,
    /** What lies before a page's turns, without its usage; absent when nothing does. */
    val older: OlderTurns? = null,
)

@Serializable
data class OutlineTurn(
    /** The turn's id on every page, as [PromptAndResponse.promptMessageId]. */
    val promptMessageId: String,
    val responseMessageIds: List<String>,
    /** The start of the prompt; empty where a very long conversation has more text than one request reads. */
    val preview: String,
    val sender: MessageSender,
)

/** Conversation-wide token usage and exact USD cost for one AI vendor. */
@Serializable
data class VendorUsageTotals(
    val aiVendor: String,
    val inputTokens: Long,
    val outputTokens: Long,
    val totalTokens: Long,
    val tokensReadFromCache: Long,
    /** Reasoning/thinking tokens — a subset of outputTokens, not additional to it. */
    val reasoningTokens: Long = 0,
    /** Sum of per-message exact costs; null when no message has a computed cost. */
    val costUsd: Double? = null,
    /** Sum of per-message reasoning costs — already included in costUsd, never add the two. */
    val reasoningCostUsd: Double? = null
)


@Serializable
data class PromptAndResponse(
    val prompt: Prompt,
    val responses: List<GenerateTextResponse>? = emptyList(),
    /** ISO-8601 createdAt of the user message that carried this prompt. */
    val promptCreatedAt: String? = null,
    /**
     * Author of the user message. Lets viewers of a shared conversation see
     * who sent each prompt instead of assuming it was themselves.
     */
    val sender: MessageSender? = null,
    /**
     * The user message's own id. Lets the client target this exact turn
     * (e.g. Regenerate) by id instead of guessing from a response's id.
     */
    val promptMessageId: String? = null
)

/** Display identity of a message author, joined from CustomerProfile. */
@Serializable
data class MessageSender(
    val customerId: String,
    /** Null when the profile has no name (or no longer exists). */
    val name: String? = null,
    val picture: String? = null
)
