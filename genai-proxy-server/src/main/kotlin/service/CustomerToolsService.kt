package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ToolMessage
import com.genflowly.messages.errorResponse
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
import com.genflowly.utils.HostResolver
import com.genflowly.utils.PublicUrls
import com.genflowly.models.api.CustomerTool
import com.genflowly.models.api.DryRunCustomerToolRequest
import com.genflowly.models.api.DryRunCustomerToolResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.ListCustomerToolsResponse
import com.genflowly.utils.CredentialHeaders
import com.genflowly.utils.SecretRedaction
import com.genflowly.models.api.UpsertCustomerToolRequest
import com.genflowly.repository.CustomerToolsRepository
import io.ktor.client.HttpClient
import com.genflowly.providers.engineCustomer
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * Per-customer declarative HTTP tools ("bring your own tool").
 *
 * The interesting part of this class is [CustomerToolValidator]: a customer
 * tool is a description of an outbound HTTP call that a *model* gets to fill
 * in, so everything that decides **where** the call goes must be fixed at
 * definition time and everything the model supplies must be declared. The
 * validator is what makes that structural rather than hopeful.
 *
 * Rejection messages are written to be shown to a user verbatim by the UI.
 */
class CustomerToolsService(
    private val customerToolsRepository: CustomerToolsRepository,
    private val json: Json,
    private val httpClient: HttpClient,
    private val retrievalServerUrl: String,
    private val keyAddresses: ConnectorKeyAddresses? = null,
) {

    suspend fun listTools(customerId: String): ListCustomerToolsResponse =
        ListCustomerToolsResponse(
            tools = customerToolsRepository.listCustomerTools(customerId).sortedBy { it.name }
        )

    suspend fun getTool(customerId: String, name: String): CustomerTool? =
        customerToolsRepository.getCustomerTool(customerId, name)

    /**
     * Create or replace a tool. The name is the identity, so saving an existing
     * name overwrites it, bumps [CustomerTool.version] and keeps the original
     * `createdAt`.
     *
     * A tool leaves draft only once the server has recorded a successful dry
     * run of the definition being saved ([dryRunCovers]); the request's
     * `lastDryRunAt` is ignored. The stored stamp carries over while the
     * definition is unchanged and is cleared when it changes.
     *
     * @throws IllegalArgumentException with a user-facing message when the
     *   definition violates any rule in [CustomerToolValidator] or [KeyPlaces],
     *   or is set `active` without such a dry run (→ HTTP 400).
     */
    suspend fun saveTool(customerId: String, request: UpsertCustomerToolRequest): CustomerTool {
        CustomerToolValidator.validate(request)

        val existing = customerToolsRepository.getCustomerTool(customerId, request.name)
        KeyPlaces.require(request, existing)
        val definition = CustomerTool(
            name = request.name,
            description = request.description.trim(),
            parameters = request.parameters,
            provider = request.provider,
            request = request.request,
            credentialRef = request.credentialRef.trim(),
            responseTransform = request.responseTransform,
            discoveredTools = request.discoveredTools,
            status = request.status,
            version = (existing?.version ?: 0) + 1,
            origin = request.origin,
            originRef = request.originRef.trim(),
            // The connector's name is set when it is connected; a save here
            // carries none, so turning it on or off must not drop it.
            label = existing?.label.orEmpty(),
            createdAt = existing?.createdAt,
        )
        val tool = if (existing != null && dryRunCovers(existing, definition)) {
            definition.copy(lastDryRunAt = existing.lastDryRunAt, dryRunFingerprint = definition.definitionFingerprint())
        } else {
            definition
        }
        requireInput(tool.status != "active" || tool.lastDryRunAt.isNotBlank(), ToolMessage.TOOL_NOT_DRY_RUN)
        keyAddresses?.settle(customerId, tool.credentialRef)
        customerToolsRepository.saveCustomerTool(customerId, tool)
        logger.info { "Saved tool '${tool.name}' v${tool.version} (${tool.status}) for customer $customerId" }
        return tool
    }

    /**
     * Whether [stored]'s recorded dry run tested [definition]. A stamp from
     * before fingerprints were recorded counts for the stored definition only.
     */
    private fun dryRunCovers(stored: CustomerTool, definition: CustomerTool): Boolean {
        if (stored.lastDryRunAt.isBlank()) return false
        val tested = stored.dryRunFingerprint.ifBlank { stored.definitionFingerprint() }
        return tested == definition.definitionFingerprint()
    }

    suspend fun deleteTool(customerId: String, name: String) {
        customerToolsRepository.deleteCustomerTool(customerId, name)
    }

    /**
     * Resolve and actually perform the call once, through the retrieval server,
     * so the editor can show the request that would be sent and the text the
     * model would see.
     *
     * [request] may carry an unsaved draft definition; when it does not, the
     * stored row named by [name] is used. The definition is validated here
     * first, so a broken template fails with this service's user-facing message
     * rather than an opaque runtime error downstream.
     *
     * Credential values are never read, decrypted or forwarded here — the
     * retrieval server resolves `{{credential.*}}` from the customer's stored
     * encrypted blob itself. customerId always comes from the authenticated
     * principal, never from the body.
     *
     * A successful dry run is what lets a tool leave `draft`, so it stamps
     * `lastDryRunAt` on the stored row (when one exists), with the fingerprint
     * of the definition it tested: a draft's, when one was sent, so saving that
     * draft next can activate it. The stamp does not bump `version`: the
     * stored definition did not change.
     *
     * @throws IllegalArgumentException when the definition fails validation (→ 400).
     * @throws IllegalStateException when no definition is supplied and none is stored (→ 404).
     */
    suspend fun dryRunTool(
        customerId: String,
        name: String,
        request: DryRunCustomerToolRequest,
    ): DryRunCustomerToolResponse {
        // Validate before anything else happens: a broken draft must not reach
        // the database, the network, or the customer's credential blob.
        val draft = request.tool
        if (draft != null) {
            requireInput(
                draft.name == name,
                ToolMessage.TOOL_NAME_MISMATCH,
                "definitionName" to draft.name,
                "pathName" to name
            )
            CustomerToolValidator.validate(draft)
        }

        val stored = customerToolsRepository.getCustomerTool(customerId, name)
        if (draft != null) KeyPlaces.require(draft, stored)
        val tool = when {
            draft != null -> CustomerTool(
                name = draft.name,
                description = draft.description.trim(),
                parameters = draft.parameters,
                provider = draft.provider,
                request = draft.request,
                credentialRef = draft.credentialRef.trim(),
                responseTransform = draft.responseTransform,
                discoveredTools = draft.discoveredTools,
                status = draft.status,
                version = stored?.version ?: 0,
                origin = draft.origin,
                originRef = draft.originRef.trim(),
                createdAt = stored?.createdAt,
            )
            // A stored row goes through the same gate — the rules may have
            // tightened since it was written.
            stored != null -> stored.also { CustomerToolValidator.validate(it.toUpsertRequest()) }
            else -> notFound(ToolMessage.TOOL_DRY_RUN_NOT_FOUND, "name" to name)
        }

        val result = postDryRun(customerId, tool, request.args)

        if (result.ok && stored != null) {
            val stampedAt = Instant.now().toString()
            customerToolsRepository.saveCustomerTool(
                customerId,
                stored.copy(lastDryRunAt = stampedAt, dryRunFingerprint = tool.definitionFingerprint())
            )
            logger.info { "Dry run of '$name' succeeded for customer $customerId; stamped lastDryRunAt" }
        }
        return result
    }

    /**
     * The shared [Json] omits fields that equal their default, which would drop
     * `provider`, `status`, `version` and friends from the wire record whenever
     * they happen to hold their default value. The tool runner reads the whole
     * record, so encode every field.
     */
    private val wireJson = Json(json) { encodeDefaults = true }

    private suspend fun postDryRun(
        customerId: String,
        tool: CustomerTool,
        args: Map<String, kotlinx.serialization.json.JsonElement>,
    ): DryRunCustomerToolResponse {
        val payload = wireJson.encodeToString(
            ToolDryRunPayload(customer_id = customerId, tool = tool, args = args)
        )
        return try {
            val response: HttpResponse = httpClient.post("$retrievalServerUrl/tools/dry-run") {
                engineCustomer(customerId)
                contentType(ContentType.Application.Json)
                setBody(payload)
            }
            val body = response.bodyAsText()
            if (!response.status.isSuccess()) {
                logger.warn { "Retrieval server /tools/dry-run returned ${response.status}: $body" }
                return failedDryRun(errorResponse(ToolMessage.TOOL_DRY_RUN_RUNNER_FAILED, params("status" to response.status)))
            }
            wireJson.decodeFromString<DryRunCustomerToolResponse>(body).withoutSecrets()
        } catch (e: Exception) {
            logger.warn { "Dry run of '${tool.name}' failed for customer $customerId: ${e.message}" }
            failedDryRun(errorResponse(ToolMessage.TOOL_DRY_RUN_RUNNER_UNREACHABLE))
        }
    }

    private fun failedDryRun(failure: ErrorResponse) = DryRunCustomerToolResponse(
        ok = false, error = failure.error, code = failure.code, params = failure.params, detail = failure.detail,
    )

    /**
     * The upstream's reply and the runner's error text go to the editor as
     * they are, and an upstream refusing a credential tends to quote it, so
     * every text field is scrubbed of key-shaped tokens first.
     */
    private fun DryRunCustomerToolResponse.withoutSecrets() = copy(
        error = SecretRedaction.redactLog(error) ?: error,
        detail = SecretRedaction.redact(detail),
        model_sees = SecretRedaction.redactLog(model_sees) ?: model_sees,
        response = response?.let { it.copy(body = SecretRedaction.redactLog(it.body) ?: it.body) },
    )
}

/** Wire payload for the retrieval server's POST /tools/dry-run. */
@Serializable
private data class ToolDryRunPayload(
    val customer_id: String,
    val tool: CustomerTool,
    val args: Map<String, kotlinx.serialization.json.JsonElement>,
)

/** Round-trips a stored row back through the same validation a save runs. */
private fun CustomerTool.toUpsertRequest() = UpsertCustomerToolRequest(
    name = name,
    description = description,
    parameters = parameters,
    provider = provider,
    request = request,
    credentialRef = credentialRef,
    responseTransform = responseTransform,
    discoveredTools = discoveredTools,
    status = status,
    origin = origin,
    originRef = originRef,
    lastDryRunAt = lastDryRunAt,
)

/**
 * Stateless validator for a customer tool definition. Every check throws
 * [IllegalArgumentException] with a message meant to be rendered verbatim in
 * the tool editor; the activity layer maps that to HTTP 400.
 *
 * Rules enforced:
 *  1. `name` matches `^[a-z][a-z0-9_]{2,63}$`.
 *  2. `name` does not collide with a built-in tool (web_search, generate_pdf).
 *  3. `description` is 10..1024 characters.
 *  4. `provider` is http|mcp; `status` is draft|active|disabled; `origin` is
 *     manual|openapi. Rules 5-9 below are the **http** shape; an mcp record is
 *     a server rather than a call, so it is validated by [validateMcpRecord]
 *     instead (https server url with no placeholders, plus an approved
 *     discoveredTools manifest).
 *  5. `parameters` is a restricted JSON Schema object: root
 *     {type:"object", properties, required}, at most 20 properties, property
 *     types limited to string/number/integer/boolean, only `description` and
 *     `enum` beside `type`; no nesting, no `$ref`, no arrays, no
 *     `additionalProperties` object.
 *  6. `request.method` is one of GET/POST/PUT/PATCH/DELETE.
 *  7. `request.url` is https and its **scheme and host are literal** — a
 *     placeholder there is rejected. That is what makes it structurally
 *     impossible for a prompt-injected argument to redirect the call.
 *  8. Every placeholder is spelled `{{args.<key>}}` or `{{credential.<key>}}`,
 *     and every `args` key is declared in `parameters.properties`.
 *  9. `responseTransform.mode` is text|json|json_path (`path` required for
 *     json_path), `maxChars` in 1..32000.
 * 10. `credentialRef` isn't the name of a built-in tool's key.
 *
 * Where `{{credential.<key>}}` may stand depends on the row that is stored, too ([KeyPlaces]).
 *
 * Whether a tool may be `active` depends on the dry runs the server recorded,
 * not on the definition, so [CustomerToolsService.saveTool] checks that.
 */
object CustomerToolValidator {

    /** Names reserved by the runtime's built-in tools. */
    val BUILTIN_TOOL_NAMES = setOf("web_search", "generate_pdf")

    val ALLOWED_METHODS = setOf("GET", "POST", "PUT", "PATCH", "DELETE")
    val ALLOWED_PROVIDERS = setOf("http", "mcp")
    val ALLOWED_STATUSES = setOf("draft", "active", "disabled")
    val ALLOWED_ORIGINS = setOf("manual", "openapi")
    val ALLOWED_PROPERTY_TYPES = setOf("string", "number", "integer", "boolean")
    val ALLOWED_TRANSFORM_MODES = setOf("text", "json", "json_path")
    val ALLOWED_BODY_TYPES = setOf("json", "form")

    const val MAX_PROPERTIES = 20
    const val MAX_RESPONSE_CHARS = 32000
    const val MIN_DESCRIPTION_LENGTH = 10
    const val MAX_DESCRIPTION_LENGTH = 1024

    private val NAME_REGEX = Regex("^[a-z][a-z0-9_]{2,63}$")
    private val PROPERTY_NAME_REGEX = Regex("^[A-Za-z_][A-Za-z0-9_]*$")

    /** Any `{{ ... }}` occurrence, so a misspelled namespace is caught too. */
    private val PLACEHOLDER_REGEX = Regex("""\{\{([^}]*)}}""")
    private val PLACEHOLDER_BODY_REGEX = Regex("""^(args|credential)\.([A-Za-z_][A-Za-z0-9_]*)$""")

    /** An RFC 9110 field name. */
    private val HEADER_NAME_REGEX = Regex("""^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$""")

    /** What no request carries: the connection's own headers, and those our services and Fly's edge in front of them go by. */
    private val RESERVED_HEADERS = setOf(
        "host", "content-length", "transfer-encoding", "connection", "keep-alive", "te", "trailer", "upgrade", "expect",
        "proxy-authenticate", "proxy-authorization",
        "x-service-timestamp", "x-service-nonce", "x-service-scope", "x-service-signature",
        "x-engine-auth", "x-engine-partition", "x-engine-origin", "x-engine-nonce", "x-engine-time", "x-engine-run-id",
        "x-engine-key-slot", "x-engine-calls-signed",
    )
    private val RESERVED_HEADER_PREFIXES = listOf("x-genflowly-", "fly-")

    /** What tells a proxy on the way where a request goes or who sends it. */
    private val ROUTING_HEADERS =
        setOf("cookie", "forwarded", "via", "x-real-ip", "x-customer-id", "x-client-app", "x-runner-id", "x-identity")
    private val ROUTING_HEADER_PREFIXES = listOf("proxy-", "x-forwarded-", "x-service-", "x-engine-")

    private val jsonParser = Json { ignoreUnknownKeys = true }

    /** [resolver] resolves the tool's host, which must reach only public addresses (PublicUrls). */
    fun validate(request: UpsertCustomerToolRequest, resolver: HostResolver = HostResolver.SYSTEM) {
        validateName(request.name)
        validateDescription(request.description)
        validateEnums(request.provider, request.status, request.origin)
        ConnectorKeyAddresses.requireOwnName(request.credentialRef)

        // An mcp record describes a SERVER, not a call: there is no method,
        // body or response transform to check, and each discovered tool brings
        // its own argument schema.
        if (request.provider == "mcp") {
            validateMcpRecord(request, resolver)
            return
        }

        val declaredArgs = validateParameters(request.parameters)
        validateRequest(request.request, declaredArgs, resolver)
        validateResponseTransform(request.responseTransform)
    }

    // ── mcp — a server, and the manifest we pinned from it ────────────────────

    /**
     * An mcp record names one server and carries the tool manifest captured when
     * the customer connected it.
     *
     * The manifest is required because binding never calls the server: the
     * runtime reads what was approved. A record with no manifest would silently
     * contribute no tools, so it is rejected here where the message can say why.
     */
    private fun validateMcpRecord(request: UpsertCustomerToolRequest, resolver: HostResolver) {
        val root = parseObject(
            request.request,
            ToolMessage.TOOL_MCP_REQUEST_NOT_JSON,
            ToolMessage.TOOL_MCP_REQUEST_NOT_JSON_OBJECT
        )

        val unknown = root.keys - setOf("url", "headers", "timeoutSeconds")
        requireInput(
            unknown.isEmpty(),
            ToolMessage.TOOL_MCP_REQUEST_UNKNOWN_FIELDS,
            "fields" to unknown.sorted().joinToString(", ")
        )

        val url = (root["url"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        requireInput(url.isNotBlank(), ToolMessage.TOOL_MCP_URL_MISSING)
        requireInput(url.startsWith("https://"), ToolMessage.TOOL_MCP_URL_NOT_HTTPS)
        requireInput(!url.contains("{{"), ToolMessage.TOOL_MCP_URL_HAS_PLACEHOLDER)
        val refusal = PublicUrls.check(url, allowedPorts = null, resolver = resolver)
        requireInput(refusal == null, ToolMessage.TOOL_MCP_URL_HOST_REFUSED, "reason" to refusal?.code)

        // Headers may carry {{credential.*}} but never {{args.*}}: they are sent
        // once per connection, before any tool call has arguments. A key is
        // never written out: it is stored as a credential and named (UA-512).
        (root["headers"] as? JsonObject)?.forEach { (headerName, value) ->
            val text = (value as? JsonPrimitive)?.contentOrNull.orEmpty()
            validateHeaderShape(headerName, text)
            PLACEHOLDER_REGEX.findAll(text).forEach { match ->
                val body = match.groupValues[1].trim()
                requireInput(
                    PLACEHOLDER_BODY_REGEX.matches(body),
                    ToolMessage.TOOL_MCP_HEADER_PLACEHOLDER_INVALID,
                    "header" to headerName,
                    "placeholder" to "{{$body}}"
                )
                requireInput(
                    body.startsWith("credential."),
                    ToolMessage.TOOL_MCP_HEADER_ARGS_PLACEHOLDER,
                    "header" to headerName,
                    "placeholder" to "{{$body}}"
                )
            }
            requireNoPlainSecret(headerName, text)
        }

        val manifest = request.discoveredTools.trim()
        requireInput(manifest.isNotEmpty(), ToolMessage.TOOL_MCP_TOOL_LIST_MISSING)
        val entries = try {
            jsonParser.parseToJsonElement(manifest) as? JsonArray
        } catch (e: Exception) {
            throw InvalidInputException(ToolMessage.TOOL_MCP_TOOL_LIST_NOT_JSON, cause = e)
        }
        if (entries == null) invalidInput(ToolMessage.TOOL_MCP_TOOL_LIST_NOT_ARRAY)
        requireInput(entries.isNotEmpty(), ToolMessage.TOOL_MCP_TOOL_LIST_EMPTY)
        entries.forEachIndexed { index, entry ->
            val obj = entry as? JsonObject
                ?: invalidInput(ToolMessage.TOOL_MCP_TOOL_LIST_ENTRY_NOT_OBJECT, "index" to index + 1)
            val toolName = (obj["name"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            requireInput(toolName.isNotBlank(), ToolMessage.TOOL_MCP_TOOL_LIST_ENTRY_NO_NAME, "index" to index + 1)
        }
    }

    // ── Identity ──────────────────────────────────────────────────────────────

    private fun validateName(name: String) {
        requireInput(NAME_REGEX.matches(name), ToolMessage.TOOL_NAME_INVALID, "name" to name)
        requireInput(
            name !in BUILTIN_TOOL_NAMES,
            ToolMessage.TOOL_NAME_RESERVED,
            "name" to name,
            "builtInNames" to BUILTIN_TOOL_NAMES.sorted().joinToString(", ")
        )
    }

    private fun validateDescription(description: String) {
        val trimmed = description.trim()
        requireInput(
            trimmed.length >= MIN_DESCRIPTION_LENGTH,
            ToolMessage.TOOL_DESCRIPTION_TOO_SHORT,
            "length" to trimmed.length,
            "min" to MIN_DESCRIPTION_LENGTH
        )
        requireInput(
            trimmed.length <= MAX_DESCRIPTION_LENGTH,
            ToolMessage.TOOL_DESCRIPTION_TOO_LONG,
            "length" to trimmed.length,
            "max" to MAX_DESCRIPTION_LENGTH
        )
    }

    private fun validateEnums(provider: String, status: String, origin: String) {
        requireInput(
            provider in ALLOWED_PROVIDERS,
            ToolMessage.TOOL_PROVIDER_UNSUPPORTED,
            "provider" to provider,
            "allowed" to ALLOWED_PROVIDERS.sorted().joinToString(", ")
        )
        requireInput(
            status in ALLOWED_STATUSES,
            ToolMessage.TOOL_STATUS_INVALID,
            "status" to status,
            "allowed" to ALLOWED_STATUSES.sorted().joinToString(", ")
        )
        requireInput(
            origin in ALLOWED_ORIGINS,
            ToolMessage.TOOL_ORIGIN_INVALID,
            "origin" to origin,
            "allowed" to ALLOWED_ORIGINS.sorted().joinToString(", ")
        )
    }

    // ── parameters — restricted JSON Schema ───────────────────────────────────

    /** @return the declared property names, used to check `{{args.*}}` placeholders. */
    private fun validateParameters(parameters: String): Set<String> {
        val root = parseObject(
            parameters,
            ToolMessage.TOOL_PARAMETERS_NOT_JSON,
            ToolMessage.TOOL_PARAMETERS_NOT_JSON_OBJECT
        )

        val unknownRootKeys = root.keys - setOf("type", "properties", "required", "additionalProperties")
        requireInput(
            unknownRootKeys.isEmpty(),
            ToolMessage.TOOL_PARAMETERS_UNKNOWN_FIELDS,
            "fields" to unknownRootKeys.sorted().joinToString(", ")
        )

        val type = (root["type"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (type != "object") {
            if (type == null) invalidInput(ToolMessage.TOOL_PARAMETERS_TYPE_MISSING)
            invalidInput(ToolMessage.TOOL_PARAMETERS_TYPE_WRONG, "type" to type)
        }

        root["additionalProperties"]?.let { additional ->
            requireInput(
                additional is JsonPrimitive && !additional.isString && additional.content.toBooleanStrictOrNull() != null,
                ToolMessage.TOOL_PARAMETERS_ADDITIONAL_PROPERTIES
            )
        }

        val properties = root["properties"] as? JsonObject
            ?: invalidInput(ToolMessage.TOOL_PARAMETERS_PROPERTIES_MISSING)
        requireInput(
            properties.size <= MAX_PROPERTIES,
            ToolMessage.TOOL_PARAMETERS_TOO_MANY,
            "count" to properties.size,
            "max" to MAX_PROPERTIES
        )

        properties.forEach { (propertyName, schema) -> validateProperty(propertyName, schema) }

        root["required"]?.let { required ->
            if (required !is JsonArray) invalidInput(ToolMessage.TOOL_PARAMETERS_REQUIRED_NOT_ARRAY)
            required.forEachIndexed { index, element ->
                val requiredName = (element as? JsonPrimitive)?.takeIf { it.isString }?.content
                    ?: invalidInput(ToolMessage.TOOL_PARAMETERS_REQUIRED_ENTRY_NOT_STRING, "index" to index + 1)
                if (!properties.containsKey(requiredName)) {
                    if (properties.isEmpty()) {
                        invalidInput(ToolMessage.TOOL_PARAMETERS_REQUIRED_NONE_DECLARED, "name" to requiredName)
                    }
                    invalidInput(
                        ToolMessage.TOOL_PARAMETERS_REQUIRED_UNDECLARED,
                        "name" to requiredName,
                        "declared" to properties.keys.sorted().joinToString(", ")
                    )
                }
            }
        }

        return properties.keys
    }

    private fun validateProperty(propertyName: String, schema: JsonElement) {
        requireInput(PROPERTY_NAME_REGEX.matches(propertyName), ToolMessage.TOOL_PARAMETER_NAME_INVALID, "name" to propertyName)
        if (schema !is JsonObject) invalidInput(ToolMessage.TOOL_PARAMETER_NOT_OBJECT, "name" to propertyName)

        val unknownKeys = schema.keys - setOf("type", "description", "enum")
        requireInput(
            unknownKeys.isEmpty(),
            ToolMessage.TOOL_PARAMETER_UNKNOWN_FIELDS,
            "name" to propertyName,
            "fields" to unknownKeys.sorted().joinToString(", ")
        )

        val type = (schema["type"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: invalidInput(
                ToolMessage.TOOL_PARAMETER_TYPE_MISSING,
                "name" to propertyName,
                "allowed" to ALLOWED_PROPERTY_TYPES.sorted().joinToString(", ")
            )
        requireInput(
            type in ALLOWED_PROPERTY_TYPES,
            ToolMessage.TOOL_PARAMETER_TYPE_UNSUPPORTED,
            "name" to propertyName,
            "type" to type,
            "allowed" to ALLOWED_PROPERTY_TYPES.sorted().joinToString(", ")
        )

        schema["description"]?.let { description ->
            requireInput(
                description is JsonPrimitive && description.isString,
                ToolMessage.TOOL_PARAMETER_DESCRIPTION_NOT_TEXT,
                "name" to propertyName
            )
        }

        schema["enum"]?.let { enum ->
            if (enum !is JsonArray || enum.isEmpty()) {
                invalidInput(ToolMessage.TOOL_PARAMETER_ENUM_INVALID, "name" to propertyName)
            }
            enum.forEach { value ->
                requireInput(
                    value is JsonPrimitive && value !is JsonNull,
                    ToolMessage.TOOL_PARAMETER_ENUM_NOT_SCALAR,
                    "name" to propertyName
                )
            }
        }
    }

    // ── request — the call template ───────────────────────────────────────────

    private fun validateRequest(requestJson: String, declaredArgs: Set<String>, resolver: HostResolver) {
        val request = parseObject(
            requestJson,
            ToolMessage.TOOL_REQUEST_NOT_JSON,
            ToolMessage.TOOL_REQUEST_NOT_JSON_OBJECT
        )

        val unknownKeys = request.keys - setOf("method", "url", "headers", "query", "body", "bodyType")
        requireInput(
            unknownKeys.isEmpty(),
            ToolMessage.TOOL_REQUEST_UNKNOWN_FIELDS,
            "fields" to unknownKeys.sorted().joinToString(", ")
        )

        // method
        val method = (request["method"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: invalidInput(ToolMessage.TOOL_REQUEST_METHOD_MISSING)
        requireInput(
            method in ALLOWED_METHODS,
            ToolMessage.TOOL_METHOD_NOT_ALLOWED,
            "method" to method,
            "allowed" to ALLOWED_METHODS.sorted().joinToString(", ")
        )

        // url — scheme and host are pinned at definition time
        val url = (request["url"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: invalidInput(ToolMessage.TOOL_REQUEST_URL_MISSING)
        validateUrl(url, resolver)

        // Collect every templated string and check the placeholders in it.
        val templated = mutableListOf<String>()
        templated += url
        templated += stringMapValues(request["headers"], "headers")
        templated += stringMapValues(request["query"], "query")
        (request["headers"] as? JsonObject)?.forEach { (headerName, value) ->
            val text = (value as JsonPrimitive).content
            validateHeaderShape(headerName, text)
            PLACEHOLDER_REGEX.findAll(text).forEach { match ->
                requireInput(
                    !match.groupValues[1].trim().startsWith("args."),
                    ToolMessage.TOOL_HEADER_ARGS_PLACEHOLDER,
                    "header" to headerName.take(100),
                    "placeholder" to match.value.take(100),
                )
            }
            requireNoPlainSecret(headerName, text)
        }

        val body = request["body"]
        if (body != null && body !is JsonNull) {
            requireInput(body is JsonObject, ToolMessage.TOOL_REQUEST_BODY_NOT_OBJECT)
            collectStrings(body, templated)

            val bodyType = (request["bodyType"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: "json"
            requireInput(
                bodyType in ALLOWED_BODY_TYPES,
                ToolMessage.TOOL_REQUEST_BODY_TYPE_INVALID,
                "allowed" to ALLOWED_BODY_TYPES.sorted().joinToString(", ")
            )
        }

        templated.forEach { validatePlaceholders(it, declaredArgs) }
    }

    private fun validateUrl(url: String, resolver: HostResolver) {
        // The authority is everything before the first '/' after "scheme://".
        val schemeSeparator = url.indexOf("://")
        requireInput(schemeSeparator > 0, ToolMessage.TOOL_URL_NOT_ABSOLUTE, "url" to url)
        requireInput(url.startsWith("https://", ignoreCase = true), ToolMessage.TOOL_URL_NOT_HTTPS, "url" to url)

        val afterScheme = schemeSeparator + 3
        val pathStart = url.indexOf('/', afterScheme).let { if (it == -1) url.length else it }
        val authority = url.substring(0, pathStart)
        val host = url.substring(afterScheme, pathStart)

        requireInput(!authority.contains("{{"), ToolMessage.TOOL_URL_HOST_PLACEHOLDER, "authority" to authority)
        requireInput(host.isNotBlank(), ToolMessage.TOOL_URL_NO_HOST, "url" to url)
        val refusal = PublicUrls.check("$authority/", allowedPorts = null, resolver = resolver)
        requireInput(refusal == null, ToolMessage.TOOL_URL_HOST_REFUSED, "url" to url.take(200), "reason" to refusal?.code)
    }

    /**
     * A header a tool may send: a valid name that neither the connection nor the platform owns
     * (Host, Cookie, hop-by-hop and proxy headers, forwarding headers, the identity headers the
     * platform's services trust), and a value with no line breaks or other control characters. The
     * engine drops the same ones, those of [hasRoutingHeader] only from a request with a key that is
     * held to its addresses: genai-engine/tests/fixtures/tool_headers.json has the cases.
     */
    fun validateHeaderShape(name: String, value: String) {
        requireInput(
            HEADER_NAME_REGEX.matches(name) && value.none { it.isISOControl() && it != '\t' },
            ToolMessage.TOOL_HEADER_INVALID,
            "header" to name.filterNot { it.isISOControl() }.take(100),
        )
        requireInput(!isReserved(name) && !isRouting(name), ToolMessage.TOOL_HEADER_NAME_NOT_ALLOWED, "header" to name)
    }

    /**
     * Whether a tool's or connector's [request], saved before these were refused, has a header that
     * the engine leaves out from the day every key is held to its addresses.
     */
    fun hasRoutingHeader(request: String): Boolean {
        val headers = runCatching { jsonParser.parseToJsonElement(request) as? JsonObject }.getOrNull()?.get("headers") as? JsonObject
        return headers.orEmpty().keys.any { !isReserved(it) && isRouting(it) }
    }

    private fun isReserved(header: String) = named(header, RESERVED_HEADERS, RESERVED_HEADER_PREFIXES)

    private fun isRouting(header: String) = named(header, ROUTING_HEADERS, ROUTING_HEADER_PREFIXES)

    private fun named(header: String, names: Set<String>, prefixes: List<String>): Boolean {
        val lower = header.trim().lowercase()
        return lower in names || prefixes.any { lower.startsWith(it) }
    }

    private fun validatePlaceholders(value: String, declaredArgs: Set<String>) {
        PLACEHOLDER_REGEX.findAll(value).forEach { match ->
            val inner = match.groupValues[1].trim()
            val parsed = PLACEHOLDER_BODY_REGEX.find(inner)
                ?: invalidInput(ToolMessage.TOOL_PLACEHOLDER_INVALID, "placeholder" to match.value)
            val namespace = parsed.groupValues[1]
            val key = parsed.groupValues[2]
            if (namespace == "args" && key !in declaredArgs) {
                if (declaredArgs.isEmpty()) {
                    invalidInput(ToolMessage.TOOL_PLACEHOLDER_NONE_DECLARED, "placeholder" to "{{args.$key}}")
                }
                invalidInput(
                    ToolMessage.TOOL_PLACEHOLDER_UNDECLARED,
                    "placeholder" to "{{args.$key}}",
                    "declared" to declaredArgs.sorted().joinToString(", ")
                )
            }
        }
    }

    // ── responseTransform ─────────────────────────────────────────────────────

    private fun validateResponseTransform(responseTransformJson: String) {
        val transform = parseObject(
            responseTransformJson,
            ToolMessage.TOOL_RESPONSE_TRANSFORM_NOT_JSON,
            ToolMessage.TOOL_RESPONSE_TRANSFORM_NOT_JSON_OBJECT
        )

        val unknownKeys = transform.keys - setOf("mode", "path", "maxChars")
        requireInput(
            unknownKeys.isEmpty(),
            ToolMessage.TOOL_RESPONSE_TRANSFORM_UNKNOWN_FIELDS,
            "fields" to unknownKeys.sorted().joinToString(", ")
        )

        val mode = (transform["mode"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: invalidInput(ToolMessage.TOOL_RESPONSE_TRANSFORM_MODE_MISSING)
        requireInput(
            mode in ALLOWED_TRANSFORM_MODES,
            ToolMessage.TOOL_RESPONSE_TRANSFORM_MODE_INVALID,
            "mode" to mode,
            "allowed" to ALLOWED_TRANSFORM_MODES.sorted().joinToString(", ")
        )

        if (mode == "json_path") {
            val path = (transform["path"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            requireInput(!path.isNullOrBlank(), ToolMessage.TOOL_RESPONSE_TRANSFORM_PATH_MISSING)
        }

        transform["maxChars"]?.let { maxChars ->
            val value = (maxChars as? JsonPrimitive)?.takeIf { !it.isString }?.content?.toIntOrNull()
                ?: invalidInput(ToolMessage.TOOL_RESPONSE_TRANSFORM_MAX_CHARS_NOT_INTEGER)
            requireInput(
                value in 1..MAX_RESPONSE_CHARS,
                ToolMessage.TOOL_RESPONSE_TRANSFORM_MAX_CHARS_OUT_OF_RANGE,
                "value" to value,
                "max" to MAX_RESPONSE_CHARS
            )
        }
    }

    // ── helpers ───────────────────────────────────────────────────────────────

    private fun parseObject(raw: String, notJson: ToolMessage, notJsonObject: ToolMessage): JsonObject {
        val element = try {
            jsonParser.parseToJsonElement(raw)
        } catch (e: Exception) {
            throw InvalidInputException(notJson, cause = e)
        }
        return element as? JsonObject ?: invalidInput(notJsonObject)
    }

    /** The string values of an optional `{name: "value"}` map field. */
    /** A header that spells a key out is refused: the key belongs in ToolCredentials, named by a placeholder (UA-512). */
    private fun requireNoPlainSecret(headerName: String, value: String) {
        requireInput(
            !CredentialHeaders.holdsPlainSecret(headerName, value),
            ToolMessage.TOOL_HEADER_PLAIN_TEXT_SECRET,
            "header" to headerName,
        )
    }

    private fun stringMapValues(element: JsonElement?, label: String): List<String> {
        if (element == null || element is JsonNull) return emptyList()
        if (element !is JsonObject) invalidInput(ToolMessage.TOOL_REQUEST_FIELD_NOT_OBJECT, "field" to label)
        return element.map { (key, value) ->
            if (value !is JsonPrimitive || !value.isString) {
                invalidInput(ToolMessage.TOOL_REQUEST_FIELD_VALUE_NOT_TEXT, "field" to label, "key" to key)
            }
            value.content
        }
    }

    /** Collects every string leaf of a body object so its placeholders are checked. */
    private fun collectStrings(element: JsonElement, into: MutableList<String>) {
        when (element) {
            is JsonObject -> element.values.forEach { collectStrings(it, into) }
            is JsonArray -> element.forEach { collectStrings(it, into) }
            is JsonPrimitive -> if (element.isString) into += element.content
            else -> Unit
        }
    }
}
