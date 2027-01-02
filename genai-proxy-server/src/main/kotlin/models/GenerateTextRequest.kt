package com.genflowly.models

import com.genflowly.models.AIVendor
import kotlinx.serialization.Serializable

@Serializable
data class GenerateTextRequest(
    val aiConfig: List<AIConfig>,
    val prompt: Prompt,
    val selectedResponseId: String?,
    val conversationId: String?,
    val client: String,
    // false → direct LLM generation: skip the agent graph (no retrieval/RAG)
    val agentic: Boolean = true,
    /** Caller-defined tools the model may call; works across all vendors */
    val tools: List<ToolDefinition> = emptyList(),
    /** "auto" (default), "required", or a specific tool name */
    val toolChoice: String? = null,
    /** Results for the previous assistant message's tool calls — continues the turn */
    val toolResults: List<ToolResult> = emptyList(),
    /**
     * JSON Schema (type=object) the response must conform to. Enforced through
     * the vendor's native structured-output mechanism, so the returned text is
     * guaranteed-parseable JSON matching the schema. Mutually exclusive with
     * [tools]. Works across all vendors.
     */
    val responseSchema: kotlinx.serialization.json.JsonObject? = null,

    /** Consent: learn new memories about the user from this conversation. */
    val learnFromConversation: Boolean = true,
    /** Consent: apply already-learned memories/preferences to this response. */
    val useLearnedPreferences: Boolean = true,

    /**
     * Agent (graph) to run this generation through: a graphId owned by the
     * customer or published by System. null (default) keeps the server-side
     * resolution: the customer's default agent, falling back to the System one.
     */
    val agentId: String? = null,

    /**
     * Project a brand-new conversation is created into (history-sidebar
     * grouping). Only read when [conversationId] is absent; a projectId that
     * doesn't exist for the caller is dropped with a warning rather than
     * failing the generation.
     */
    val projectId: String? = null,

    /**
     * The caller's own id for this request, e.g. a new UUID. The same request sent again with it, as after a lost
     * connection, is answered with the replies of the first one: no model runs, and is paid, twice.
     */
    val generationId: String? = null,
)

/**
 * Tool the model may call. Two flavors:
 * - Function tool (type=null): `parameters` is a JSON Schema object; works on all vendors.
 * - Native Anthropic tool (type set, e.g. "computer_20250124"): passed through untranslated
 *   with `options` (e.g. display_width_px/display_height_px) merged in. Claude only.
 */
@Serializable
data class ToolDefinition(
    val name: String,
    val description: String = "",
    val parameters: kotlinx.serialization.json.JsonObject? = null,
    val type: String? = null,
    val options: kotlinx.serialization.json.JsonObject? = null
)

/** Caller-executed result of a tool call from a previous assistant message. */
@Serializable
data class ToolResult(
    val toolCallId: String,
    val content: String,
    /** Images in the result (e.g. computer-use screenshots). Claude only. */
    val images: List<ToolResultImage> = emptyList()
)

/**
 * Image in a tool result. Provide either base64 [data] directly, or an [s3Key]
 * of an object uploaded via POST /attachments.
 */
@Serializable
data class ToolResultImage(
    val data: String? = null,
    val s3Key: String? = null,
    val mediaType: String = "image/png"
)

@Serializable
data class AIConfig(
    val aiVendor: AIVendor,
    val model: String,
    val maxTokens: Int? = null,
    /**
     * Reasoning effort for this vendor/model ("none"|"low"|"medium"|"high";
     * null = vendor default). On generate requests it rides to the response
     * generator, where it overrides the agent's node-config thinking_level;
     * in AIConfigPreferences.preferredModels it is the vendor's stored
     * default. Invalid values are warned-and-ignored downstream, not an
     * error, unless they are too long to keep (MAX_TURN_FIELD_CHARS).
     */
    val thinkingLevel: String? = null
)


@Serializable
data class Prompt(
    val instructionId: String,
    val instructionVersion: String,
    val prompt: String,
    val attachments: List<AttachmentRef> = emptyList(),
)