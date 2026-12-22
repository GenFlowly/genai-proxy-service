package com.genflowly.models.api

import com.genflowly.models.Space
import kotlinx.serialization.Serializable

/**
 * A customer-owned project grouping conversations in the history sidebar.
 * Deleting a project unassigns its conversations; it never deletes them.
 */
@Serializable
data class Project(
    val projectId: String,
    val name: String,
    val createdAt: String,
    val updatedAt: String,
    val space: Space = Space.CHAT
)

/** [space]: "chat" (the default) or "build", fixed for the project's life. */
@Serializable
data class CreateProjectRequest(val name: String, val space: String? = null)

@Serializable
data class RenameProjectRequest(val name: String)

@Serializable
data class GetProjectsResponse(
    val projects: List<Project>,
    /**
     * Cursor for the next page — present only when the caller requested
     * paginated reads via pageSize; the default full listing leaves it null.
     */
    val lastEvaluatedKey: String? = null
)
