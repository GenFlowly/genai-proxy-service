package com.genflowly.service

import com.genflowly.DynamoDBConstants.GRAPH_NAME_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.CodingMessage
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.ProjectMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.models.api.CodingLevel
import com.genflowly.models.api.CodingPreference
import com.genflowly.models.api.CodingScope
import com.genflowly.models.api.McpServerRef
import com.genflowly.models.api.ResolvedCodingPreference
import com.genflowly.repository.CodingPreferenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.LocalMcpServerRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.service.LocalMcpServerService.Companion.CONNECTOR
import com.genflowly.service.LocalMcpServerService.Companion.LOCAL
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant

/**
 * Coding preferences: what a coding agent may do, saved in our app per chat, project or agent
 * (an agent's apply to its Try it runs, which have no chat). The coding CLI on the Mac reads the
 * level from the job; when nothing is saved the Mac app asks. A preference can only name the
 * account's own chats, projects and agents (and the System agents it can run). It also lists the
 * MCP servers a coding agent may use there: the account's connectors and local servers.
 */
class CodingPreferenceService(
    private val preferences: CodingPreferenceRepository,
    private val conversationService: ConversationService,
    private val conversationRepository: ConversationRepository,
    private val projectRepository: ProjectRepository,
    private val graphRepository: GraphRepository,
    private val clock: () -> Instant = Instant::now,
    private val connectors: ConnectorsService? = null,
    private val localServers: LocalMcpServerRepository? = null,
) {

    /** Every saved preference, each with its chat's, project's or agent's name. */
    suspend fun list(customerId: String): List<CodingPreference> =
        preferences.list(customerId).map { it.copy(name = nameOf(customerId, it)) }

    suspend fun get(customerId: String, scopeCode: String, id: String): CodingPreference {
        val scope = scopeOf(scopeCode)
        return preferences.get(customerId, scope, id)
            ?: notFound(CodingMessage.CODING_PREFERENCE_NOT_FOUND, "scope" to scope.code)
    }

    /** [mcpServers] null keeps the servers already allowed there; each one must be the account's. */
    suspend fun save(
        customerId: String, scopeCode: String, id: String, levelCode: String, mcpServers: List<McpServerRef>? = null,
    ): CodingPreference {
        val scope = scopeOf(scopeCode)
        val level = CodingLevel.fromCode(levelCode)
            ?: invalidInput(CodingMessage.CODING_PREFERENCE_LEVEL_INVALID, "level" to levelCode)
        val name = requireTarget(customerId, scope, id)
        val servers = if (mcpServers == null) {
            preferences.get(customerId, scope, id)?.mcpServers.orEmpty()
        } else {
            requireServers(customerId, mcpServers.distinct())
        }
        val saved = CodingPreference(scope.code, id, level.code, setBy = customerId, setAt = clock().toString(), mcpServers = servers)
        preferences.put(customerId, saved)
        return saved.copy(name = name)
    }

    /**
     * A preference the Mac app pushed in a Build sync: saved with the same checks as [save] when
     * [updatedAt] is later than the saved one's (the last writer wins). Answers whether it was written.
     */
    suspend fun sync(
        customerId: String, scopeCode: String, id: String, levelCode: String, mcpServers: List<McpServerRef>, updatedAt: String,
    ): Boolean {
        val scope = scopeOf(scopeCode)
        val level = CodingLevel.fromCode(levelCode)
            ?: invalidInput(CodingMessage.CODING_PREFERENCE_LEVEL_INVALID, "level" to levelCode)
        requireTarget(customerId, scope, id)
        val old = preferences.get(customerId, scope, id)
        if (old != null && !Instant.parse(updatedAt).isAfter(runCatching { Instant.parse(old.changedAt) }.getOrDefault(Instant.EPOCH))) return false
        val servers = requireServers(customerId, mcpServers.distinct())
        preferences.put(customerId, CodingPreference(scope.code, id, level.code, setBy = customerId, setAt = updatedAt, mcpServers = servers, updatedAt = updatedAt))
        return true
    }

    /** Every saved preference as the Build sync carries it, without names. */
    suspend fun synced(customerId: String): List<CodingPreference> =
        preferences.list(customerId).sortedWith(compareBy({ it.scope }, { it.id }))

    suspend fun clear(customerId: String, scopeCode: String, id: String) {
        val scope = scopeOf(scopeCode)
        if (!preferences.delete(customerId, scope, id)) {
            notFound(CodingMessage.CODING_PREFERENCE_NOT_FOUND, "scope" to scope.code)
        }
    }

    /** Called when the chat or project itself is deleted. */
    suspend fun forget(customerId: String, scope: CodingScope, id: String) {
        preferences.delete(customerId, scope, id)
    }

    /**
     * The level a run's Coding agent steps start from. A chat's preference wins over its
     * project's; a Try it run (no chat) uses the agent's. With nothing saved the source is
     * "none" and the Mac app asks.
     */
    suspend fun resolve(customerId: String, conversationId: String?, agentId: String?, testRun: Boolean): ResolvedCodingPreference {
        if (testRun || conversationId.isNullOrBlank()) {
            val agent = agentId?.takeIf { it.isNotBlank() }?.let { preferences.get(customerId, CodingScope.AGENT, it) }
            return ResolvedCodingPreference(
                agent?.level, if (agent != null) "agent" else "none", agentId = agentId,
                mcpServers = allowedServers(customerId, agent?.mcpServers.orEmpty()),
            )
        }
        val projectId = conversationRepository.getConversationAttributes(conversationId, customerId)?.projectId
        val chat = preferences.get(customerId, CodingScope.CHAT, conversationId)
        val project = if (chat == null && projectId != null) preferences.get(customerId, CodingScope.PROJECT, projectId) else null
        val (level, source) = when {
            chat != null -> chat.level to "chat"
            project != null -> project.level to "project"
            else -> null to "none"
        }
        return ResolvedCodingPreference(
            level, source, conversationId = conversationId, projectId = projectId,
            mcpServers = allowedServers(customerId, (chat ?: project)?.mcpServers.orEmpty()),
        )
    }

    /**
     * The servers as a job carries them: a connector by id and name only (its url and key stay
     * here), a local server with how to start it and the names of its secrets. One removed
     * since is left out.
     */
    private suspend fun allowedServers(customerId: String, refs: List<McpServerRef>): List<JsonObject> {
        if (refs.isEmpty()) return emptyList()
        val connected = if (refs.any { it.kind == CONNECTOR }) {
            // Only an MCP connector can be offered to a coding agent; an OpenAPI one isn't an MCP server.
            connectors?.listConnectors(customerId)?.connectors.orEmpty().filter { it.kind == "mcp" }.associateBy { it.id }
        } else {
            emptyMap()
        }
        val local = if (refs.any { it.kind == LOCAL }) localServers?.list(customerId).orEmpty().associateBy { it.id } else emptyMap()
        return refs.mapNotNull { ref ->
            when (ref.kind) {
                CONNECTOR -> connected[ref.id]?.let { connector ->
                    buildJsonObject {
                        put("kind", CONNECTOR)
                        put("id", connector.id)
                        put("name", connector.label)
                    }
                }
                LOCAL -> local[ref.id]?.let { server ->
                    buildJsonObject {
                        put("kind", LOCAL)
                        put("id", server.id)
                        put("name", server.name)
                        put("command", server.command)
                        put("args", JsonArray(server.args.map { JsonPrimitive(it) }))
                        put("secretNames", JsonArray(server.secretNames.map { JsonPrimitive(it) }))
                    }
                }
                else -> null
            }
        }
    }

    /** The servers, each one the account's own connector or local server; else 400 or 404. */
    private suspend fun requireServers(customerId: String, refs: List<McpServerRef>): List<McpServerRef> {
        refs.firstOrNull { it.kind != CONNECTOR && it.kind != LOCAL }?.let {
            invalidInput(CodingMessage.CODING_MCP_SERVER_KIND_INVALID, "kind" to it.kind)
        }
        val known = allowedServers(customerId, refs).map { McpServerRef(it["kind"].text(), it["id"].text()) }.toSet()
        refs.firstOrNull { it !in known }?.let { notFound(CodingMessage.CODING_MCP_SERVER_NOT_FOUND, "id" to it.id) }
        return refs
    }

    private fun kotlinx.serialization.json.JsonElement?.text(): String = (this as? JsonPrimitive)?.content.orEmpty()

    /**
     * Servers the Mac app's run dialog ticked, as a job carries them: each one the account's own
     * MCP connector or local server (else 400 or 404).
     */
    suspend fun jobServers(customerId: String, refs: List<McpServerRef>): List<JsonObject> =
        allowedServers(customerId, requireServers(customerId, refs.distinct()))

    private fun scopeOf(code: String): CodingScope =
        CodingScope.fromCode(code) ?: invalidInput(CodingMessage.CODING_PREFERENCE_SCOPE_INVALID, "scope" to code)

    /** The target's name; 404 when the account can't see it. */
    private suspend fun requireTarget(customerId: String, scope: CodingScope, id: String): String? = when (scope) {
        CodingScope.CHAT -> {
            if (conversationService.getConversationRole(id, customerId) == null) {
                notFound(ConversationMessage.CONVERSATION_NOT_FOUND)
            }
            conversationRepository.getConversationAttributes(id, customerId)?.title
        }
        CodingScope.PROJECT -> (projectRepository.getProject(customerId, id) ?: notFound(ProjectMessage.PROJECT_NOT_FOUND)).name
        CodingScope.AGENT -> {
            val graph = graphRepository.getCustomerGraph(id)
            val owner = graph?.get("customerId")?.s()
            if (graph == null || (owner != customerId && owner != SYSTEM_GRAPH_OWNER)) {
                notFound(AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to id)
            }
            graph[GRAPH_NAME_KEY]?.s()
        }
    }

    private suspend fun nameOf(customerId: String, preference: CodingPreference): String? = runCatching {
        when (CodingScope.fromCode(preference.scope)) {
            CodingScope.CHAT -> conversationRepository.getConversationAttributes(preference.id, customerId)?.title
            CodingScope.PROJECT -> projectRepository.getProject(customerId, preference.id)?.name
            CodingScope.AGENT -> graphRepository.getCustomerGraph(preference.id)?.get(GRAPH_NAME_KEY)?.s()
            null -> null
        }
    }.getOrNull()
}
