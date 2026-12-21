package com.genflowly.models.api

import java.security.MessageDigest
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * A customer-defined declarative HTTP tool ("bring your own tool").
 *
 * The row carries no secrets: [credentialRef] names a sort key in the
 * customer's CustomerToolCredentials space, whose values stay KMS-encrypted
 * there and are resolved only at execution time.
 *
 * [parameters], [request] and [responseTransform] are transported as JSON
 * *strings* rather than typed objects — the same choice the graph editor makes
 * for node config. It keeps the stored DynamoDB attribute byte-identical to
 * what the client sent and lets the shape evolve (http today, mcp later)
 * without a serializer change on every field.
 */
@Serializable
data class CustomerTool(
    /** Model-facing tool name; per-customer unique (it is the sort key). */
    val name: String,
    /** Model-facing description, 10..1024 chars. */
    val description: String,
    /** JSON string: a restricted, non-nested JSON Schema object. */
    val parameters: String,
    /** "http" (one record, one call) or "mcp" (one record, one server). */
    val provider: String = "http",
    /** JSON string: the call template (method/url/headers/query/body/bodyType). */
    val request: String,
    /** CustomerToolCredentials sort key, or "" when the tool needs no auth. */
    val credentialRef: String = "",
    /** JSON string: {mode, path, maxChars}. */
    val responseTransform: String,
    /** "draft" | "active" | "disabled". Only "active" is ever bound to an agent. */
    val status: String = "draft",
    /** Bumped on every save. */
    val version: Int = 1,
    /** "manual" | "openapi". */
    val origin: String = "manual",
    /** Spec/docs URL that produced this tool, for audit. */
    val originRef: String = "",
    /**
     * ISO-8601, when the server last recorded a successful dry run; "" before
     * one. Only the dry run writes it: a save keeps it while the definition
     * it tested ([dryRunFingerprint]) is the one saved, and clears it otherwise.
     */
    val lastDryRunAt: String = "",
    /**
     * mcp only. JSON string: the server's tool manifest, captured and approved
     * when the customer connected it — `[{name, description, inputSchema}, ...]`.
     *
     * Pinned rather than discovered at bind time for two reasons. Discovery on
     * every request would put a network round trip on the critical path, and,
     * more importantly, a tool's description is text placed directly into the
     * model's context: a server free to rewrite it between turns could steer the
     * agent through a channel the customer never sees. A changed manifest is a
     * change someone re-approves.
     */
    val discoveredTools: String = "",
    /**
     * mcp only. What the customer called the connection when they connected
     * it, shown as the connector's name; "" when they gave none, and the
     * server's host is shown instead.
     */
    val label: String = "",
    val createdAt: String? = null,
    val updatedAt: String? = null,
    /**
     * The [definitionFingerprint] of the definition the last successful dry run
     * tested; "" when none was recorded, or the stamp predates fingerprints.
     * Server-side only: never serialized, so no client or tool runner sees or
     * sets it.
     */
    @Transient
    val dryRunFingerprint: String = "",
) {
    /**
     * SHA-256 (hex) of what a dry run exercises: the provider, the argument
     * schema, the call template (an mcp record's server), the credential it
     * signs with, the response transform and an mcp record's pinned manifest.
     * JSON fields are hashed in compact form, so reformatting one changes
     * nothing. The name is the row's identity; the description, status,
     * origin and label play no part in a dry run.
     */
    fun definitionFingerprint(): String {
        fun compact(text: String) = runCatching { Json.parseToJsonElement(text).toString() }.getOrDefault(text)
        val fields = listOf(provider, compact(parameters), compact(request), credentialRef, compact(responseTransform), compact(discoveredTools))
        val digest = MessageDigest.getInstance("SHA-256").digest(JsonArray(fields.map(::JsonPrimitive)).toString().toByteArray())
        return digest.joinToString("") { "%02x".format(it) }
    }

    /**
     * The names a step lists to call this record: its own name for an http
     * tool, `<record>_<tool>` for each tool an mcp record's manifest pins,
     * as the retrieval server names them (graph_tools mcp_tool._tool_name).
     */
    fun modelFacingNames(): List<String> {
        if (provider != "mcp") return listOf(name)
        val manifest = runCatching { Json.parseToJsonElement(discoveredTools) as? JsonArray }.getOrNull()
            ?: return emptyList()
        return manifest.mapNotNull { entry ->
            val remote = ((entry as? JsonObject)?.get("name") as? JsonPrimitive)?.content?.trim()
            if (remote.isNullOrEmpty()) return@mapNotNull null
            val cleaned = remote.map { if (it.isLetterOrDigit() || it == '_') it else '_' }.joinToString("").trim('_')
            "${name.trim()}_$cleaned".lowercase().take(64)
        }
    }
}

/**
 * Create-or-replace body for `POST /api/v1/tools`. [name] is the identity, so a
 * POST with an existing name overwrites that tool and bumps its version.
 */
@Serializable
data class UpsertCustomerToolRequest(
    val name: String,
    val description: String,
    /** http only: the restricted JSON Schema for the model's arguments. An mcp
     *  record leaves this empty — each discovered tool carries its own schema. */
    val parameters: String = "",
    /** "http" (one record, one call) or "mcp" (one record, one server). */
    val provider: String = "http",
    val request: String,
    val credentialRef: String = "",
    /** http only: {mode, path, maxChars}. Unused by mcp, whose results are
     *  already content blocks. */
    val responseTransform: String = "",
    /** mcp only: the server's approved tool manifest. See [CustomerTool.discoveredTools]. */
    val discoveredTools: String = "",
    val status: String = "draft",
    val origin: String = "manual",
    val originRef: String = "",
    /** Ignored: only a dry run the server recorded lets a tool leave draft ([CustomerTool.lastDryRunAt]). */
    val lastDryRunAt: String = "",
)

@Serializable
data class ListCustomerToolsResponse(
    val tools: List<CustomerTool>
)

// ── Dry run ───────────────────────────────────────────────────────────────────

/**
 * Body of `POST /api/v1/tools/{name}/dry-run`.
 *
 * [tool] lets an *unsaved* draft be tested straight from the editor; when it is
 * omitted the stored row named by the path is used instead. There is
 * deliberately no customerId here — it always comes from the authenticated
 * principal.
 */
@Serializable
data class DryRunCustomerToolRequest(
    /** The definition to test; null means "use the stored tool with this name". */
    val tool: UpsertCustomerToolRequest? = null,
    /** Sample arguments, as the model would supply them. */
    val args: Map<String, kotlinx.serialization.json.JsonElement> = emptyMap(),
)

/** The request the retrieval server actually resolved and sent. */
@Serializable
data class DryRunResolvedRequest(
    val method: String,
    val url: String,
    val headers: Map<String, String> = emptyMap(),
    val query: Map<String, String> = emptyMap(),
    val body: kotlinx.serialization.json.JsonElement? = null,
)

/** What the upstream API answered. */
@Serializable
data class DryRunHttpResponse(
    val status_code: Int,
    val body: String,
    val truncated: Boolean = false,
)

/**
 * The retrieval server's dry-run result, relayed to the client unchanged —
 * field names are the retrieval server's, so the editor and the runtime read
 * exactly the same payload.
 */
@Serializable
data class DryRunCustomerToolResponse(
    val ok: Boolean,
    val request: DryRunResolvedRequest? = null,
    val response: DryRunHttpResponse? = null,
    /** The text the model would receive, after responseTransform. */
    val model_sees: String? = null,
    val error: String? = null,
    /** [error]'s code, params and detail, as in [ErrorResponse]: the apps translate by them. */
    val code: String? = null,
    val params: Map<String, String>? = null,
    val detail: String? = null,
)
