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
import com.genflowly.models.api.ResolvedCodingPreference
import com.genflowly.repository.CodingPreferenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.ProjectRepository
import java.time.Instant

/**
 * Coding preferences: what a coding agent may do, saved in our app per chat, project or agent
 * (an agent's apply to its Try it runs, which have no chat). The coding CLI on the Mac reads the
 * level from the job; when nothing is saved the Mac app asks. A preference can only name the
 * account's own chats, projects and agents (and the System agents it can run).
 */
class CodingPreferenceService(
    private val preferences: CodingPreferenceRepository,
    private val conversationService: ConversationService,
    private val conversationRepository: ConversationRepository,
    private val projectRepository: ProjectRepository,
    private val graphRepository: GraphRepository,
    private val clock: () -> Instant = Instant::now,
) {

    /** Every saved preference, each with its chat's, project's or agent's name. */
    suspend fun list(customerId: String): List<CodingPreference> =
        preferences.list(customerId).map { it.copy(name = nameOf(customerId, it)) }

    suspend fun get(customerId: String, scopeCode: String, id: String): CodingPreference {
        val scope = scopeOf(scopeCode)
        return preferences.get(customerId, scope, id)
            ?: notFound(CodingMessage.CODING_PREFERENCE_NOT_FOUND, "scope" to scope.code)
    }

    suspend fun save(customerId: String, scopeCode: String, id: String, levelCode: String): CodingPreference {
        val scope = scopeOf(scopeCode)
        val level = CodingLevel.fromCode(levelCode)
            ?: invalidInput(CodingMessage.CODING_PREFERENCE_LEVEL_INVALID, "level" to levelCode)
        val name = requireTarget(customerId, scope, id)
        val saved = CodingPreference(scope.code, id, level.code, setBy = customerId, setAt = clock().toString())
        preferences.put(customerId, saved)
        return saved.copy(name = name)
    }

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
            return ResolvedCodingPreference(agent?.level, if (agent != null) "agent" else "none", agentId = agentId)
        }
        val projectId = conversationRepository.getConversationAttributes(conversationId, customerId)?.projectId
        val chat = preferences.get(customerId, CodingScope.CHAT, conversationId)
        val project = if (chat == null && projectId != null) preferences.get(customerId, CodingScope.PROJECT, projectId) else null
        val (level, source) = when {
            chat != null -> chat.level to "chat"
            project != null -> project.level to "project"
            else -> null to "none"
        }
        return ResolvedCodingPreference(level, source, conversationId = conversationId, projectId = projectId)
    }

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
