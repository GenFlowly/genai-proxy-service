package com.genflowly.service

import com.genflowly.DynamoDBConstants.BUILT_IN_TOOL_TYPES
import com.genflowly.messages.ConnectorMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.messages.errorResponse
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
import com.genflowly.models.api.ConnectMcpConnectorRequest
import com.genflowly.models.api.ConnectMcpConnectorResponse
import com.genflowly.models.api.Connector
import com.genflowly.models.api.ConnectorOperation
import com.genflowly.models.api.CustomerTool
import com.genflowly.models.api.DeleteConnectorResponse
import com.genflowly.models.api.DiscoverMcpConnectorRequest
import com.genflowly.models.api.DiscoverMcpConnectorResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.ImportConnectorResponse
import com.genflowly.models.api.ImportOpenApiConnectorRequest
import com.genflowly.models.api.ListConnectorsResponse
import com.genflowly.models.api.LocalMcpServer
import com.genflowly.models.api.McpServerRef
import com.genflowly.repository.CodingPreferenceRepository
import com.genflowly.models.api.McpConnectorTool
import com.genflowly.models.api.PreviewOpenApiConnectorRequest
import com.genflowly.models.api.PreviewOpenApiConnectorResponse
import com.genflowly.models.api.UpsertCustomerToolRequest
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.utils.CredentialHeaders
import io.ktor.client.HttpClient
import com.genflowly.providers.engineCustomer
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import java.security.MessageDigest
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * Connectors: one thing the customer connects, many tools out.
 *
 * Two things about this class are worth knowing before changing it.
 *
 * **It owns no storage.** A connector is derived by grouping `CustomerTools`
 * rows — an mcp row is a connector by itself, openapi rows are a connector when
 * they share an `originRef`. Local MCP servers (kind "local") are listed too;
 * they are [LocalMcpServerService]'s and never run here. A connector therefore cannot drift out of sync
 * with the tools it claims to have produced, because it *is* those tools.
 *
 * **It never fetches the customer's url.** Both the spec url and the MCP server
 * url are user-supplied, so both are handed to the retrieval server's
 * SSRF-hardened client. The preview and discover steps write nothing at all:
 * they exist so a human can read what they are about to give an agent, and only
 * the second call — import or connect — persists anything.
 *
 * Rejection messages are written to be shown to a user verbatim by the UI.
 */
class ConnectorsService(
    private val customerToolsRepository: CustomerToolsRepository,
    private val json: Json,
    private val httpClient: HttpClient,
    private val retrievalServerUrl: String,
    private val localServers: LocalMcpServerService? = null,
    private val codingPreferences: CodingPreferenceRepository? = null,
    private val credentials: CustomerCredentialsService? = null,
    private val keyAddresses: ConnectorKeyAddresses? = null,
) {

    // ── Listing: connectors derived from the rows that already exist ──────────

    suspend fun listConnectors(customerId: String): ListConnectorsResponse {
        val local = localServers?.list(customerId).orEmpty().map { localConnector(it) }
        val rows = customerToolsRepository.listCustomerTools(customerId)
        val hasKey = connectorKeys(customerId)
        val remote = deriveConnectors(rows).map { connector ->
            val its = rowsOf(rows, connector)
            connector.copy(
                cloud = hasKey(connector.credentialRef, its),
                addresses = its.mapNotNull(ConnectorKeyAddresses::addressOf).distinct().sorted(),
            )
        }
        return ListConnectorsResponse(connectors = (remote + local).sortedWith(compareBy({ it.label.lowercase() }, { it.id })))
    }

    /** Whether a connector has the key it needs: none is needed, or one is stored that goes to the address of each of its rows. */
    private suspend fun connectorKeys(customerId: String): (String, List<CustomerTool>) -> Boolean {
        val goesTo = keyAddresses?.goesTo(customerId) ?: { _, _ -> false }
        return { ref, rows -> ref.isBlank() || rows.all { goesTo(ref, ConnectorKeyAddresses.addressOf(it)) } }
    }

    // ── OpenAPI: preview (writes nothing) then import ─────────────────────────

    /**
     * Ask the retrieval server what tools a spec would yield. Nothing is stored:
     * this is the screen the customer reads before deciding.
     *
     * An unreachable or unhappy retrieval server becomes `ok = false` with a
     * user-facing message rather than an exception, exactly as a dry run does.
     */
    suspend fun previewOpenApi(
        customerId: String,
        request: PreviewOpenApiConnectorRequest,
    ): PreviewOpenApiConnectorResponse {
        val specUrl = request.specUrl.trim()
        requireInput(specUrl.isNotBlank(), ConnectorMessage.CONNECTOR_SPEC_URL_MISSING)

        val payload = wireJson.encodeToString(
            OpenApiPreviewPayload(
                customer_id = customerId,
                spec_url = specUrl,
                credential_ref = request.credentialRef.trim(),
            )
        )
        return forward(
            path = "/connectors/openapi/preview",
            customerId = customerId,
            payload = payload,
            onFailure = { failure ->
                PreviewOpenApiConnectorResponse(
                    ok = false, error = failure.error, code = failure.code, params = failure.params, detail = failure.detail,
                )
            },
        )
    }

    /**
     * Turn the ticked operations into draft tools.
     *
     * All-or-nothing on validation: every generated row goes through
     * [CustomerToolValidator] first and, if any fails, nothing is written and
     * the message names each operation that failed and why. Half an import is
     * worse than none — the customer approved a set, not a subset, and the
     * connector's tool count would no longer describe what they saw.
     *
     * Rows are saved as `draft`: a tool still earns `active` through its own
     * dry run, which import deliberately does not perform (importing twenty
     * operations must not fire twenty calls at somebody's API).
     *
     * @throws IllegalArgumentException with a user-facing message (→ HTTP 400).
     */
    suspend fun importOpenApi(
        customerId: String,
        request: ImportOpenApiConnectorRequest,
    ): ImportConnectorResponse {
        val specUrl = request.specUrl.trim()
        val drafts = openApiDrafts(
            specUrl, request.credentialRef.trim(), request.operations, stored = customerToolsRepository.listCustomerTools(customerId),
        )

        keyAddresses?.settle(customerId, request.credentialRef.trim())
        val saved = drafts.map { draft -> persist(customerId, draft) }
        logger.info { "Imported ${saved.size} draft tools from $specUrl for customer $customerId" }

        return ImportConnectorResponse(
            connector = specConnector(specUrl, saved),
            tools = saved,
        )
    }

    /**
     * The ticked operations as validated drafts, all or nothing: every one goes through
     * [CustomerToolValidator] and [KeyPlaces], and when any fails none is returned and the message
     * names each. [stored] are the rows an operation may be unchanged from.
     */
    private fun openApiDrafts(
        specUrl: String, credentialRef: String, operations: List<ConnectorOperation>, stored: List<CustomerTool>,
    ): List<UpsertCustomerToolRequest> {
        requireInput(specUrl.isNotBlank(), ConnectorMessage.CONNECTOR_IMPORT_SPEC_URL_MISSING)
        ConnectorKeyAddresses.requireOwnName(credentialRef)
        requireInput(operations.isNotEmpty(), ConnectorMessage.CONNECTOR_IMPORT_NOTHING_SELECTED)
        requireInput(
            operations.size <= MAX_IMPORTED_OPERATIONS,
            ConnectorMessage.CONNECTOR_IMPORT_TOO_MANY_OPERATIONS,
            "count" to operations.size,
            "max" to MAX_IMPORTED_OPERATIONS
        )

        // The name is the sort key, so two operations sharing one would
        // silently overwrite each other instead of importing.
        val duplicates = operations
            .groupBy { it.name.trim() }
            .filterValues { it.size > 1 }
            .keys
        requireInput(
            duplicates.isEmpty(),
            ConnectorMessage.CONNECTOR_IMPORT_DUPLICATE_NAMES,
            "names" to duplicates.sorted().joinToString(", ")
        )

        val drafts = operations.map { operation -> operation to operation.toDraft(specUrl, credentialRef) }

        val failures = drafts.mapNotNull { (operation, draft) ->
            try {
                CustomerToolValidator.validate(draft)
                KeyPlaces.require(draft, stored.firstOrNull { it.name == draft.name })
                null
            } catch (e: IllegalArgumentException) {
                operation.label() to (e.message ?: "The generated tool definition is not valid.")
            }
        }
        if (failures.isNotEmpty()) {
            invalidInput(
                if (drafts.size == 1) ConnectorMessage.CONNECTOR_IMPORT_OPERATION_INVALID
                else ConnectorMessage.CONNECTOR_IMPORT_OPERATIONS_INVALID,
                "failed" to failures.size,
                "total" to drafts.size,
                "failures" to failures.joinToString(" ") { (name, reason) -> "$name — $reason" }
            )
        }
        return drafts.map { it.second }
    }

    // ── MCP: discover (writes nothing) then connect ───────────────────────────

    /**
     * Ask the retrieval server what an MCP server offers. Nothing is stored;
     * the customer approves the list, and that approval is what `connect` pins.
     */
    suspend fun discoverMcp(
        customerId: String,
        request: DiscoverMcpConnectorRequest,
    ): DiscoverMcpConnectorResponse {
        val serverUrl = request.serverUrl.trim()
        requireInput(serverUrl.isNotBlank(), ConnectorMessage.CONNECTOR_MCP_URL_MISSING)
        requireNoCredentialValues(request.headers)
        request.headers.forEach { (name, value) -> CustomerToolValidator.validateHeaderShape(name, value) }
        ConnectorKeyAddresses.requireOwnName(request.credentialRef)

        val payload = wireJson.encodeToString(
            McpDiscoverPayload(
                customer_id = customerId,
                server_url = serverUrl,
                credential_ref = request.credentialRef.trim(),
                headers = request.headers,
            )
        )
        return forward(
            path = "/connectors/mcp/discover",
            customerId = customerId,
            payload = payload,
            onFailure = { failure ->
                DiscoverMcpConnectorResponse(
                    ok = false, error = failure.error, code = failure.code, params = failure.params, detail = failure.detail,
                )
            },
        )
    }

    /**
     * Save the approved server as one `provider: "mcp"` row with its manifest
     * pinned in [CustomerTool.discoveredTools].
     *
     * The manifest comes from the request rather than from a fresh discovery
     * call on purpose: a tool description is text placed straight into the
     * model's context, so what the agent is told must be what a human read. A
     * server that has changed its answer since the discover step gets
     * re-approved, not silently accepted.
     *
     * @throws IllegalArgumentException with a user-facing message (→ HTTP 400).
     */
    suspend fun connectMcp(
        customerId: String,
        request: ConnectMcpConnectorRequest,
    ): ConnectMcpConnectorResponse {
        val serverUrl = request.serverUrl.trim()
        requireInput(serverUrl.isNotBlank(), ConnectorMessage.CONNECTOR_MCP_CONNECT_URL_MISSING)
        requireNoCredentialValues(request.headers)
        requireInput(request.tools.isNotEmpty(), ConnectorMessage.CONNECTOR_MCP_NO_TOOLS_APPROVED)

        val label = request.label.trim().ifBlank { labelFor(serverUrl) }
        val shown = shortLabel(label)
        // An explicit name is the caller's choice and keeps upsert semantics. A
        // DERIVED name is not a choice anyone made, so it must never overwrite
        // somebody else's connector: two labels can slug to the same thing, and
        // the fallback chain ends at a constant, so a collision is not exotic.
        val explicitName = request.name.trim()
        val draft = mcpDraft(
            name = explicitName.ifBlank {
                availableName(customerId, toolNameFrom(label, serverUrl), serverUrl)
            },
            description = request.description.trim().ifBlank { describedBy(shown, serverUrl, request.tools.size) },
            serverUrl = serverUrl,
            credentialRef = request.credentialRef.trim(),
            headers = request.headers,
            tools = request.tools,
        )
        CustomerToolValidator.validate(draft)

        keyAddresses?.settle(customerId, draft.credentialRef)
        val saved = persist(customerId, draft, label = shortLabel(request.label))
        logger.info {
            "Connected MCP server $serverUrl as '${saved.name}' with ${request.tools.size} approved tools " +
                "for customer $customerId"
        }

        return ConnectMcpConnectorResponse(
            connector = mcpConnector(saved),
            tool = saved,
        )
    }


    private fun mcpDraft(
        name: String, description: String, serverUrl: String, credentialRef: String, headers: Map<String, String>, tools: List<McpConnectorTool>,
    ) = UpsertCustomerToolRequest(
        name = name,
        description = description,
        // An mcp record describes a server; each discovered tool carries its
        // own argument schema, so there is no shared `parameters` here.
        parameters = "",
        provider = "mcp",
        request = mcpRequestTemplate(serverUrl, headers),
        credentialRef = credentialRef,
        responseTransform = "",
        discoveredTools = manifestOf(tools),
        status = "draft",
        // `origin` only distinguishes hand-written from spec-generated rows;
        // an MCP server came from neither a spec nor a generator, so it
        // keeps the default. `originRef` still records where it came from.
        origin = "manual",
        originRef = serverUrl,
    )

    /**
     * The derived name, or the first free variant of it.
     *
     * Re-connecting the SAME server reuses its existing row — that is how a
     * changed manifest gets re-approved, and it must update rather than pile up
     * `notion_2`. A different server that happens to derive the same name gets
     * a suffix instead of silently replacing the first one.
     */
    private suspend fun availableName(
        customerId: String,
        derived: String,
        serverUrl: String,
    ): String {
        val existing = customerToolsRepository.getCustomerTool(customerId, derived)
            ?: return derived
        if (existing.originRef.trim() == serverUrl || existing.mcpServerUrl() == serverUrl) {
            return derived  // the same server, reconnecting
        }
        for (suffix in 2..99) {
            val candidate = "${derived.take(60)}_$suffix"
            if (!NAME_SHAPE.matches(candidate)) continue
            val taken = customerToolsRepository.getCustomerTool(customerId, candidate)
            if (taken == null) return candidate
            if (taken.originRef.trim() == serverUrl || taken.mcpServerUrl() == serverUrl) {
                return candidate
            }
        }
        invalidInput(ConnectorMessage.CONNECTOR_NAME_TAKEN, "name" to derived)
    }

    /**
     * A model-facing name from what the customer called the connection, so the
     * UI can ask for "Notion" rather than for a sort key. Falls back to the
     * server's host, then to a generic name, and always lands inside the tool
     * name regex — a name that does not is rejected by the validator with a
     * message about a field the customer never filled in.
     */
    private fun toolNameFrom(label: String, serverUrl: String): String {
        val candidates = listOf(label, labelFor(serverUrl), "mcp server")
        for (candidate in candidates) {
            val cleaned = NON_NAME_CHARS.replace(candidate.lowercase(), "_").trim('_')
            val prefixed = if (cleaned.firstOrNull()?.isLetter() == true) cleaned else "mcp_$cleaned"
            val name = prefixed.trim('_').take(64)
            if (NAME_SHAPE.matches(name)) return name
        }
        return "mcp_server"
    }

    private fun describedBy(label: String, serverUrl: String, toolCount: Int) =
        "The $label tools, from the MCP server at ${labelFor(serverUrl).ifBlank { serverUrl }} " +
            "($toolCount approved ${if (toolCount == 1) "tool" else "tools"})."

    // ── Disconnect ────────────────────────────────────────────────────────────

    /**
     * Remove every tool the connector produced, and the key it used when nothing
     * else of the customer's uses that key and it isn't a built-in tool's
     * ([BUILT_IN_TOOL_TYPES]).
     *
     * [DeleteConnectorResponse.removed] counts the tools the customer was shown
     * — manifest entries for an MCP server, rows for a spec — so the number in
     * the confirmation matches the number in the listing.
     *
     * @throws IllegalStateException when no connector has that id (→ HTTP 404).
     */
    suspend fun deleteConnector(customerId: String, id: String): DeleteConnectorResponse {
        localServers?.let { servers ->
            val server = servers.find(customerId, id)
            if (server != null) {
                servers.remove(customerId, id)
                return DeleteConnectorResponse(id = id, removed = server.tools.size, rowsDeleted = 1)
            }
        }
        return deleteRemoteConnector(customerId, id)
    }

    /**
     * [deleteConnector] for an mcp or openapi connector only. Its rows are what it is found by, so they
     * go last: a deletion that stopped can be asked for again, and leaves no key behind.
     */
    suspend fun deleteRemoteConnector(customerId: String, id: String): DeleteConnectorResponse {
        val rows = customerToolsRepository.listCustomerTools(customerId)
        val connector = deriveConnectors(rows).firstOrNull { it.id == id }
            ?: notFound(ConnectorMessage.CONNECTOR_NOT_FOUND, "id" to id)

        val doomed = rowsOf(rows, connector)
        codingPreferences?.removeServer(customerId, McpServerRef(LocalMcpServerService.CONNECTOR, id))
        val kept = (rows - doomed.toSet()).map { it.credentialRef.trim() }.toSet()
        doomed.map { it.credentialRef.trim() }
            .filter { it.isNotEmpty() && it !in kept && it !in BUILT_IN_TOOL_TYPES }.toSet()
            .forEach { ref -> credentials?.removeToolCredentials(customerId, ref) }
        doomed.forEach { customerToolsRepository.deleteCustomerTool(customerId, it.name) }
        logger.info {
            "Disconnected ${connector.kind} connector '$id' for customer $customerId: " +
                "${doomed.size} row(s), ${connector.toolCount} tool(s)"
        }

        return DeleteConnectorResponse(
            id = id,
            removed = connector.toolCount,
            rowsDeleted = doomed.size,
        )
    }

    // ── Build sync: the Mac app's connectors ──────────────────────────────────

    /**
     * An MCP connector the Mac app pushed in a Build sync, with [connectMcp]'s checks. Its id
     * names the row when that row is free or is the same server; a row of another server or tool
     * keeps its name, and this one takes the first free variant ([availableName]), which a push
     * again after a lost reply finds by its url. The row is written when [updatedAt] is later
     * than the row's (the last writer wins) and something in it changed. Answers the row's name.
     */
    suspend fun syncMcp(
        customerId: String,
        id: String,
        label: String,
        serverUrl: String,
        credentialRef: String,
        headers: Map<String, String>,
        tools: List<McpConnectorTool>,
        updatedAt: String,
    ): String {
        val url = serverUrl.trim()
        requireInput(url.isNotBlank(), ConnectorMessage.CONNECTOR_MCP_CONNECT_URL_MISSING)
        requireNoCredentialValues(headers)
        requireInput(tools.isNotEmpty(), ConnectorMessage.CONNECTOR_MCP_NO_TOOLS_APPROVED)
        val named = label.trim().ifBlank { labelFor(url) }
        val name = availableName(customerId, id.takeIf { NAME_SHAPE.matches(it) } ?: toolNameFrom(named, url), url)
        val draft = mcpDraft(name, describedBy(shortLabel(named), url, tools.size), url, credentialRef.trim(), headers, tools)
        CustomerToolValidator.validate(draft)
        val existing = customerToolsRepository.getCustomerTool(customerId, name)
        if (existing == null || wins(updatedAt, existing.updatedAt)) {
            keyAddresses?.settle(customerId, draft.credentialRef)
            syncedRow(draft, existing, shortLabel(label), updatedAt)?.let { customerToolsRepository.saveCustomerTool(customerId, it, updatedAt = updatedAt) }
        }
        return name
    }

    /**
     * An OpenAPI connector the Mac app pushed in a Build sync, with [importOpenApi]'s checks. Its
     * id is always [slugFor] its spec url. When [updatedAt] is later than the connector's last
     * change, its rows become the pushed operations, all of them or none: changed ones written, ones
     * no longer pushed removed. An operation named like a tool that isn't this connector's refuses the connector
     * (SYNC_TOOL_NAME_TAKEN). Answers the connector's id.
     */
    suspend fun syncOpenApi(
        customerId: String,
        id: String,
        specUrl: String,
        credentialRef: String,
        operations: List<ConnectorOperation>,
        updatedAt: String,
    ): String {
        val url = specUrl.trim()
        val rows = customerToolsRepository.listCustomerTools(customerId)
        val group = rows.filter { it.isSpecGenerated() && it.originRef.trim() == url }
        val drafts = openApiDrafts(url, credentialRef.trim(), operations, stored = group)
        val serverId = slugFor(url)
        if (group.isNotEmpty() && !wins(updatedAt, lastChange(group))) return serverId
        val others = (rows - group.toSet()).map { it.name }.toSet()
        drafts.firstOrNull { it.name in others }?.let { invalidInput(SyncMessage.SYNC_TOOL_NAME_TAKEN, "id" to id, "name" to it.name) }
        keyAddresses?.settle(customerId, credentialRef.trim())
        val changed = drafts.mapNotNull { draft -> syncedRow(draft, group.firstOrNull { it.name == draft.name }, "", updatedAt) }
        val removed = group.map { it.name } - drafts.map { it.name }.toSet()
        if (changed.isNotEmpty() || removed.isNotEmpty()) customerToolsRepository.replaceCustomerTools(customerId, changed, removed, updatedAt)
        return serverId
    }

    /**
     * Every mcp and openapi connector as the Build sync's pull carries it, by id: what a push
     * takes, plus `cloud`.
     */
    suspend fun synced(customerId: String): List<JsonObject> {
        val rows = customerToolsRepository.listCustomerTools(customerId)
        val hasKey = connectorKeys(customerId)
        val mcp = rows.filter { it.isMcp() }.map { row ->
            val connector = mcpConnector(row)
            buildJsonObject {
                put("id", connector.id)
                put("kind", connector.kind)
                put("label", connector.label)
                put("ref", connector.ref)
                put("credentialRef", connector.credentialRef)
                put("headers", (parsed(row.request) as? JsonObject)?.get("headers") as? JsonObject ?: JsonObject(emptyMap()))
                put("tools", parsed(row.discoveredTools) as? JsonArray ?: JsonArray(emptyList()))
                put("updatedAt", row.updatedAt ?: row.createdAt)
                put("cloud", hasKey(connector.credentialRef, listOf(row)))
            }
        }
        val specs = rows.filter { it.isSpecGenerated() }.groupBy { it.originRef.trim() }.map { (ref, group) ->
            val connector = specConnector(ref, group)
            buildJsonObject {
                put("id", connector.id)
                put("kind", connector.kind)
                put("label", connector.label)
                put("ref", connector.ref)
                put("credentialRef", connector.credentialRef)
                put("operations", JsonArray(group.sortedBy { it.name }.map { row ->
                    buildJsonObject {
                        put("name", row.name)
                        put("description", row.description)
                        put("parameters", parsed(row.parameters))
                        put("request", parsed(row.request))
                        put("responseTransform", parsed(row.responseTransform))
                    }
                }))
                put("updatedAt", lastChange(group))
                put("cloud", hasKey(connector.credentialRef, group))
            }
        }
        return (mcp + specs).sortedBy { (it["id"] as JsonPrimitive).content }
    }

    /** Every connector key stored here as the Build sync's pull carries it, by name: `{credentialRef, savedAt}`, never the key. */
    suspend fun syncedKeys(customerId: String): List<JsonObject> =
        keyAddresses?.savedKeys(customerId).orEmpty().toSortedMap().map { (name, savedAt) ->
            buildJsonObject { put("credentialRef", name); put("savedAt", savedAt) }
        }

    private fun parsed(text: String): kotlinx.serialization.json.JsonElement =
        text.takeIf { it.isNotBlank() }?.let { runCatching { parser.parseToJsonElement(it) }.getOrNull() } ?: kotlinx.serialization.json.JsonNull

    /** When the latest of [rows] changed, by time rather than by text: "…00.5Z" is later than "…00Z". */
    private fun lastChange(rows: List<CustomerTool>): String? =
        rows.mapNotNull { it.updatedAt }.maxByOrNull { runCatching { Instant.parse(it) }.getOrDefault(Instant.EPOCH) }

    /** Whether a change made at [pushedAt] is later than the server's, made at [serverAt]. */
    private fun wins(pushedAt: String, serverAt: String?): Boolean {
        val server = serverAt?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return true
        return Instant.parse(pushedAt).isAfter(server)
    }

    /**
     * A synced row to write at [updatedAt]. A new row starts as a draft, as [persist] makes
     * it. A row that exists ([existing]) is changed in place: it keeps its status, its dry run
     * and its birth date, and its version goes up only when its definition changed; one whose
     * definition, label and description are already these is left as it is (null).
     */
    private fun syncedRow(draft: UpsertCustomerToolRequest, existing: CustomerTool?, label: String, updatedAt: String): CustomerTool? {
        if (existing == null) return rowOf(draft, null, label, updatedAt)
        val changed = existing.copy(
            description = draft.description, parameters = draft.parameters, provider = draft.provider, request = draft.request,
            credentialRef = draft.credentialRef, responseTransform = draft.responseTransform, discoveredTools = draft.discoveredTools,
            origin = draft.origin, originRef = draft.originRef, label = label,
        )
        val redefined = changed.definitionFingerprint() != existing.definitionFingerprint()
        if (!redefined && changed.label == existing.label && changed.description == existing.description) return null
        return if (redefined) changed.copy(version = existing.version + 1) else changed
    }

    // ── Deriving connectors from rows ─────────────────────────────────────────

    private fun deriveConnectors(rows: List<CustomerTool>): List<Connector> {
        val mcp = rows.filter { it.isMcp() }.map { mcpConnector(it) }
        val specs = rows.filter { it.isSpecGenerated() }
            .groupBy { it.originRef.trim() }
            .map { (ref, group) -> specConnector(ref, group) }
        // Hand-written tools belong to no connector and are simply not listed.
        return (mcp + specs).sortedWith(compareBy({ it.label.lowercase() }, { it.id }))
    }

    /** The rows that a derived connector is made of — what a delete removes. */
    private fun rowsOf(rows: List<CustomerTool>, connector: Connector): List<CustomerTool> =
        if (connector.kind == "mcp") {
            rows.filter { it.isMcp() && it.name == connector.id }
        } else {
            rows.filter { it.isSpecGenerated() && it.originRef.trim() == connector.ref }
        }

    private fun mcpConnector(row: CustomerTool): Connector {
        val serverUrl = row.mcpServerUrl()
        return Connector(
            id = row.name,
            kind = "mcp",
            label = row.label.trim().ifBlank { labelFor(serverUrl) }.ifBlank { row.name },
            ref = serverUrl,
            toolCount = manifestSize(row.discoveredTools),
            credentialRef = row.credentialRef,
            connectedAt = row.createdAt.orEmpty(),
        )
    }

    private fun localConnector(server: LocalMcpServer) = Connector(
        id = server.id,
        kind = LocalMcpServerService.LOCAL,
        label = server.name,
        ref = (listOf(server.command) + server.args).joinToString(" "),
        toolCount = server.tools.size,
        connectedAt = server.createdAt,
        local = server,
        macs = server.macs,
    )

    private fun specConnector(ref: String, group: List<CustomerTool>) = Connector(
        id = slugFor(ref),
        kind = "openapi",
        label = labelFor(ref).ifBlank { ref },
        ref = ref,
        toolCount = group.size,
        credentialRef = group.firstOrNull { it.credentialRef.isNotBlank() }?.credentialRef.orEmpty(),
        connectedAt = group.mapNotNull { it.createdAt }.minOrNull().orEmpty(),
    )

    private fun CustomerTool.isMcp() = provider == "mcp"

    private fun CustomerTool.isSpecGenerated() =
        provider != "mcp" && origin == "openapi" && originRef.isNotBlank()

    /** The server url an mcp row points at: its request template, else its audit ref. */
    private fun CustomerTool.mcpServerUrl(): String {
        val fromTemplate = runCatching {
            ((parser.parseToJsonElement(request) as? JsonObject)?.get("url") as? JsonPrimitive)?.content
        }.getOrNull()
        return fromTemplate?.takeIf { it.isNotBlank() } ?: originRef
    }

    // ── Saving ────────────────────────────────────────────────────────────────

    /**
     * Write one validated row, preserving the version chain and birth date of a
     * row that already carries the same name — the same contract [saveTool]
     * honours, so importing over an earlier import updates rather than resets.
     */
    private suspend fun persist(
        customerId: String,
        draft: UpsertCustomerToolRequest,
        label: String = "",
    ): CustomerTool {
        val tool = rowOf(draft, customerToolsRepository.getCustomerTool(customerId, draft.name), label)
        customerToolsRepository.saveCustomerTool(customerId, tool)
        return tool
    }

    /** The row [draft] makes, in place of [existing] or born at [createdAt]. */
    private fun rowOf(draft: UpsertCustomerToolRequest, existing: CustomerTool?, label: String, createdAt: String = Instant.now().toString()) =
        CustomerTool(
            name = draft.name,
            description = draft.description,
            parameters = draft.parameters,
            provider = draft.provider,
            request = draft.request,
            credentialRef = draft.credentialRef,
            responseTransform = draft.responseTransform,
            discoveredTools = draft.discoveredTools,
            status = draft.status,
            version = (existing?.version ?: 0) + 1,
            origin = draft.origin,
            originRef = draft.originRef,
            lastDryRunAt = draft.lastDryRunAt,
            label = label,
            createdAt = existing?.createdAt ?: createdAt,
        )

    // ── Forwarding to the retrieval server ────────────────────────────────────

    /**
     * The shared [Json] omits fields that equal their default, which would drop
     * an empty `credential_ref` or `headers` from the wire record. The retrieval
     * server reads the whole payload, so encode every field. It sends null for
     * the fields a failed preview or discovery leaves out, so read null as the
     * default.
     */
    private val wireJson = Json(json) { encodeDefaults = true; coerceInputValues = true }

    private val parser = Json { ignoreUnknownKeys = true; isLenient = true }

    private suspend inline fun <reified T> forward(
        path: String,
        customerId: String,
        payload: String,
        onFailure: (ErrorResponse) -> T,
    ): T = try {
        val response: HttpResponse = httpClient.post("$retrievalServerUrl$path") {
            engineCustomer(customerId)
            contentType(ContentType.Application.Json)
            setBody(payload)
        }
        val body = response.bodyAsText()
        if (!response.status.isSuccess()) {
            logger.warn { "Retrieval server $path returned ${response.status}: $body" }
            onFailure(errorResponse(ConnectorMessage.CONNECTOR_SERVICE_FAILED, params("status" to response.status)))
        } else {
            wireJson.decodeFromString<T>(body)
        }
    } catch (e: Exception) {
        logger.warn { "Connector call to $path failed: ${e.message}" }
        onFailure(errorResponse(ConnectorMessage.CONNECTOR_SERVICE_UNREACHABLE))
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    /**
     * A credential value must never travel in a connector request body — only
     * the ref that names one. A header known to carry credentials is therefore
     * required to reference one instead of spelling it out.
     */
    private fun requireNoCredentialValues(headers: Map<String, String>) {
        headers.forEach { (name, value) ->
            requireInput(
                !CredentialHeaders.holdsPlainSecret(name, value),
                ConnectorMessage.CONNECTOR_HEADER_PLAIN_TEXT_KEY,
                "header" to name
            )
        }
    }

    private fun mcpRequestTemplate(serverUrl: String, headers: Map<String, String>): String =
        buildJsonObject {
            put("url", serverUrl)
            if (headers.isNotEmpty()) {
                put("headers", JsonObject(headers.mapValues { (_, value) -> JsonPrimitive(value) }))
            }
        }.toString()

    /** The approved manifest, exactly as it will be handed to the model. */
    private fun manifestOf(tools: List<McpConnectorTool>): String =
        JsonArray(
            tools.map { tool ->
                buildJsonObject {
                    put("name", tool.name)
                    put("description", tool.description)
                    tool.inputSchema?.let { schema -> put("inputSchema", schema) }
                }
            }
        ).toString()

    private fun manifestSize(discoveredTools: String): Int =
        runCatching { (parser.parseToJsonElement(discoveredTools) as? JsonArray)?.size ?: 0 }.getOrDefault(0)

    private fun ConnectorOperation.toDraft(specUrl: String, credentialRef: String) = UpsertCustomerToolRequest(
        name = name.trim(),
        description = description.trim(),
        parameters = parameters?.toString().orEmpty(),
        provider = "http",
        request = request?.toString().orEmpty(),
        credentialRef = credentialRef,
        responseTransform = responseTransform?.toString().orEmpty(),
        status = "draft",
        origin = "openapi",
        originRef = specUrl,
        lastDryRunAt = "",
    )

    /** How an operation is named in an all-or-nothing rejection message. */
    private fun ConnectorOperation.label(): String {
        val trimmed = name.trim()
        val where = listOf(method.trim(), path.trim()).filter { it.isNotBlank() }.joinToString(" ")
        return when {
            trimmed.isNotBlank() && where.isNotBlank() -> "$trimmed ($where)"
            trimmed.isNotBlank() -> trimmed
            where.isNotBlank() -> where
            else -> "(unnamed operation)"
        }
    }

    companion object {
        /** The most characters of a connector's label that are kept, as many as a local MCP server's name has: it is shown wherever the connector is, the Mac app's dialogs among them. */
        const val MAX_LABEL_LENGTH = 64

        /** [label] cut to [MAX_LABEL_LENGTH] characters, never inside one. A label stored before the limit is read as it is. */
        fun shortLabel(label: String): String {
            val trimmed = label.trim()
            if (trimmed.codePointCount(0, trimmed.length) <= MAX_LABEL_LENGTH) return trimmed
            return trimmed.substring(0, trimmed.offsetByCodePoints(0, MAX_LABEL_LENGTH)).trim()
        }

        /** The selection cap the UI states, enforced here so it is a rule, not a hint. */
        const val MAX_IMPORTED_OPERATIONS = 20


        private val NON_SLUG_CHARS = Regex("[^a-z0-9]+")
        private val NON_NAME_CHARS = Regex("[^a-z0-9]+")

        /** The tool name regex the validator enforces, checked before it does. */
        private val NAME_SHAPE = Regex("^[a-z][a-z0-9_]{2,63}$")

        /**
         * A stable id for a spec connector: a readable slug of the url plus a
         * short digest of the whole url, so two specs differing only past the
         * truncation point stay distinct and the id is the same in every
         * process. The digest guarantees a `-`, which an mcp connector's id —
         * a tool name, `^[a-z][a-z0-9_]{2,63}$` — can never contain, so the two
         * kinds of id cannot collide in the `{id}` path.
         */
        fun slugFor(ref: String): String {
            val trimmed = ref.trim()
            val withoutScheme = trimmed.substringAfter("://", trimmed)
            val readable = NON_SLUG_CHARS.replace(withoutScheme.lowercase(), "-")
                .trim('-')
                .take(48)
                .trim('-')
            val digest = MessageDigest.getInstance("SHA-256")
                .digest(trimmed.toByteArray())
                .take(4)
                .joinToString("") { byte -> "%02x".format(byte) }
            return if (readable.isEmpty()) "spec-$digest" else "$readable-$digest"
        }

        /** The host of a url, for a label a person can read. */
        fun labelFor(ref: String): String {
            val trimmed = ref.trim()
            val afterScheme = trimmed.substringAfter("://", trimmed)
            val authority = afterScheme.substringBefore('/').substringAfter('@')
            val host = authority.substringBefore(':')
            return host.removePrefix("www.")
        }
    }
}

/** Wire payload for the retrieval server's POST /connectors/openapi/preview. */
@Serializable
private data class OpenApiPreviewPayload(
    val customer_id: String,
    val spec_url: String,
    val credential_ref: String,
)

/** Wire payload for the retrieval server's POST /connectors/mcp/discover. */
@Serializable
private data class McpDiscoverPayload(
    val customer_id: String,
    val server_url: String,
    val credential_ref: String,
    val headers: Map<String, String>,
)
