package com.genflowly.service

import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ProjectMessage
import com.genflowly.messages.requireInput
import com.genflowly.models.Space
import com.genflowly.models.api.CodingScope
import com.genflowly.models.api.GetProjectsResponse
import com.genflowly.models.api.Project
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ProjectRepository
import java.time.Instant
import org.slf4j.LoggerFactory

class ProjectNotFoundException : Exception(ProjectMessage.PROJECT_NOT_FOUND.english), HasServerMessage {
    override val serverMessage = ProjectMessage.PROJECT_NOT_FOUND
    override val params = emptyMap<String, String>()
}

/**
 * Project CRUD for the history sidebar's Projects section. Membership (which
 * conversation sits in which project) is written on Conversation rows and
 * managed by ConversationManagementService; this service owns the project
 * entities themselves — including delete, which unassigns the project's
 * conversations rather than deleting them.
 */
class ProjectService(
    private val projectRepository: ProjectRepository,
    private val conversationRepository: ConversationRepository,
    private val cacheVersionService: CacheVersionService,
    private val memoryService: MemoryService,
    private val codingPreferences: CodingPreferenceService,
) {
    private val logger = LoggerFactory.getLogger(ProjectService::class.java)

    suspend fun createProject(customerId: String, name: String, space: Space = Space.CHAT): Project {
        val project = projectRepository.createProject(customerId, validateName(name), space)
        cacheVersionService.bumpCustomer(customerId, CacheVersionRepository.Resource.PROJECTS)
        return project
    }

    /**
     * The customer's projects in [space]. Without pageSize: the full list,
     * most recently updated first (what the sidebar renders). With pageSize:
     * one cursor-paged chunk in projectId order — the base table has no
     * updatedAt sort key, so a paged read cannot honor the recency ordering.
     * The other space's projects are dropped from the chunk read, so a page
     * can come back short; its cursor still marks where the next one starts.
     */
    suspend fun getProjects(
        customerId: String,
        pageSize: Int? = null,
        exclusiveStartKey: String? = null,
        space: Space = Space.CHAT
    ): GetProjectsResponse {
        if (pageSize == null) {
            return GetProjectsResponse(
                projects = projectRepository.getProjects(customerId)
                    .filter { it.space == space }
                    .sortedByDescending { it.updatedAt }
            )
        }
        val (projects, nextKey) = projectRepository.getProjectsPage(customerId, pageSize, exclusiveStartKey)
        return GetProjectsResponse(projects = projects.filter { it.space == space }, lastEvaluatedKey = nextKey)
    }

    suspend fun renameProject(customerId: String, projectId: String, name: String) {
        val renamed = projectRepository.renameProject(customerId, projectId, validateName(name))
        if (!renamed) {
            throw ProjectNotFoundException()
        }
        cacheVersionService.bumpCustomer(customerId, CacheVersionRepository.Resource.PROJECTS)
    }

    /**
     * Non-destructive delete: every conversation in the project is unassigned
     * (it falls back to the global history sections), then the project row
     * goes. Unassign-first means a mid-crash leaves a retryable state — the
     * project still exists with fewer members — never dangling projectIds.
     * The project's memories lose it the same way, and a memory left in no
     * project is deleted.
     */
    suspend fun deleteProject(customerId: String, projectId: String) {
        val project = projectRepository.getProject(customerId, projectId)
            ?: throw ProjectNotFoundException()
        val assigned = conversationRepository.getConversationIdsByProject(customerId, projectId)
        assigned.forEach { conversationRepository.removeConversationProject(it, customerId) }
        if (assigned.isNotEmpty()) {
            logger.info("Unassigned ${assigned.size} conversations while deleting project $projectId")
        }
        memoryService.removeProject(customerId, projectId)
        codingPreferences.forget(customerId, CodingScope.PROJECT, projectId)
        // A build project's row stays as its tombstone, so every Mac's next pull drops it too.
        if (project.space == Space.BUILD) projectRepository.tombstoneBuildProject(customerId, projectId, Instant.now().toString())
        else projectRepository.deleteProject(customerId, projectId)
        cacheVersionService.bumpCustomer(customerId, CacheVersionRepository.Resource.PROJECTS)
    }

    private fun validateName(name: String): String {
        val trimmed = name.trim()
        requireInput(trimmed.isNotEmpty(), ProjectMessage.PROJECT_NAME_BLANK)
        requireInput(trimmed.length <= MAX_NAME_LENGTH, ProjectMessage.PROJECT_NAME_TOO_LONG, "max" to MAX_NAME_LENGTH)
        return trimmed
    }

    companion object {
        const val MAX_NAME_LENGTH = 100
    }
}
