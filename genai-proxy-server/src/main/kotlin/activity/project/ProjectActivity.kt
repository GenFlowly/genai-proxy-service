package com.genflowly.activity.project

import com.genflowly.Routes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ProjectMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.Space
import com.genflowly.models.api.CreateProjectRequest
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GetProjectsResponse
import com.genflowly.models.api.Project
import com.genflowly.models.api.RenameProjectRequest
import com.genflowly.models.api.GetCustomerConversationsResponse
import com.genflowly.models.api.StatusResponse
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ProjectNotFoundException
import com.genflowly.service.ProjectService
import com.genflowly.utils.SPACE_PARAM
import com.genflowly.utils.SPACE_PARAM_DESCRIPTION
import com.genflowly.utils.requireAuthenticatedCustomerId
import com.genflowly.utils.spaceParam
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route

fun Route.registerProjectRoutes(
    projectService: ProjectService,
    customerProfileService: CustomerProfileService,
    conversationManagementService: ConversationManagementService
) {
    authenticate("auth0", "apiKey") {
        post(Routes.CREATE_PROJECT, {
            tags("Projects")
            summary = "Create a project"
            description = "Creates a project grouping conversations in the history sidebar. " +
                    "Conversations join it via /conversation/assign-project or by passing " +
                    "projectId when their first message is generated. A project is in one " +
                    "space (chat by default, or build) and holds only that space's conversations."
            request {
                body<CreateProjectRequest> {
                    description = "Project name (trimmed; 1-${ProjectService.MAX_NAME_LENGTH} characters) " +
                            "and optional space (chat or build)"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "The created project"
                    body<Project>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Blank or too-long project name, or unknown space (SPACE_INVALID)"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val request = call.receive<CreateProjectRequest>()
                val project = projectService.createProject(customerId, request.name, Space.parse(request.space))
                call.respond(HttpStatusCode.OK, project)
            } catch (e: IllegalArgumentException) {
                call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }

        get(Routes.GET_PROJECT_CONVERSATIONS, {
            tags("Projects")
            summary = "List a project's conversations"
            description = "One page of the project's conversations, most recently updated first, " +
                    "read via the sparse projectIndex GSI. A page can come back shorter than " +
                    "pageSize (archived members are dropped after the index read) — follow " +
                    "lastEvaluatedKey, not the page length, to know when the project is exhausted."
            request {
                queryParameter<String>("projectId") {
                    description = "Project whose conversations to list"
                    required = true
                }
                queryParameter<Int>("pageSize") {
                    description = "Page size, 1-50 (default 50)"
                    required = false
                }
                queryParameter<String>("lastEvaluatedKey") {
                    description = "Pagination cursor returned by the previous page"
                    required = false
                }
                queryParameter<String>(SPACE_PARAM) {
                    description = "chat (default) or build: the space the project must be in"
                    required = false
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "One page of the project's conversations plus the cursor for the next page"
                    body<GetCustomerConversationsResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Missing projectId, unknown space (SPACE_INVALID), or the project is in " +
                            "the other space (PROJECT_NOT_IN_CONVERSATION_SPACE)"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val projectId = call.request.queryParameters["projectId"]?.takeIf { it.isNotBlank() }
                if (projectId == null) {
                    call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "projectId")
                    return@get
                }
                val pageSize = (call.request.queryParameters["pageSize"]?.toIntOrNull() ?: 50).coerceIn(1, 50)
                val exclusiveStartKey = call.request.queryParameters["lastEvaluatedKey"]?.takeIf { it.isNotBlank() }

                call.respond(
                    HttpStatusCode.OK,
                    conversationManagementService.getProjectConversations(
                        customerId = customerId,
                        projectId = projectId,
                        pageSize = pageSize,
                        exclusiveStartKey = exclusiveStartKey,
                        space = call.spaceParam()
                    )
                )
            } catch (e: InvalidInputException) {
                call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }

        get(Routes.GET_PROJECTS, {
            tags("Projects")
            summary = "List the caller's projects"
            description = "Every project of one space owned by the caller, most recently updated first. " +
                    "Pass pageSize for cursor-paginated reads (projectId order); a page can come " +
                    "back short, since the other space's projects are left out of it."
            request {
                queryParameter<Int>("pageSize") {
                    description = "Page size, 1-100; omit for the full recency-ordered list"
                    required = false
                }
                queryParameter<String>("lastEvaluatedKey") {
                    description = "Pagination cursor returned by the previous page"
                    required = false
                }
                queryParameter<String>(SPACE_PARAM) {
                    description = SPACE_PARAM_DESCRIPTION
                    required = false
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "The caller's projects"
                    body<GetProjectsResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Unknown space (SPACE_INVALID)"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val pageSize = call.request.queryParameters["pageSize"]?.toIntOrNull()?.coerceIn(1, 100)
                val exclusiveStartKey = call.request.queryParameters["lastEvaluatedKey"]?.takeIf { it.isNotBlank() }
                call.respond(HttpStatusCode.OK, projectService.getProjects(customerId, pageSize, exclusiveStartKey, call.spaceParam()))
            } catch (e: InvalidInputException) {
                call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }

        post(Routes.RENAME_PROJECT, {
            tags("Projects")
            summary = "Rename a project"
            description = "Conversation summaries resolve the project name at read time, " +
                    "so the new name shows up in the history sidebar immediately."
            request {
                queryParameter<String>("projectId") {
                    description = "Project to rename"
                    required = true
                }
                body<RenameProjectRequest> {
                    description = "New name (trimmed; 1-${ProjectService.MAX_NAME_LENGTH} characters)"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Project renamed"
                    body<StatusResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Missing projectId, or blank/too-long name"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.NotFound) {
                    description = "Project does not exist for the caller"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val projectId = call.request.queryParameters["projectId"]
                if (projectId.isNullOrBlank()) {
                    return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "projectId")
                }
                val request = call.receive<RenameProjectRequest>()
                projectService.renameProject(customerId, projectId, request.name)
                call.respond(HttpStatusCode.OK, mapOf("status" to "success"))
            } catch (e: IllegalArgumentException) {
                call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: ProjectNotFoundException) {
                call.respondError(HttpStatusCode.NotFound, e, ProjectMessage.PROJECT_NOT_FOUND)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }

        delete(Routes.DELETE_PROJECT, {
            tags("Projects")
            summary = "Delete a project"
            description = "Non-destructive for conversations: every conversation in the project " +
                    "is unassigned (it returns to the global history sections) and only the " +
                    "project itself is deleted."
            request {
                queryParameter<String>("projectId") {
                    description = "Project to delete"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Project deleted; its conversations were unassigned"
                    body<StatusResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Missing projectId"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.NotFound) {
                    description = "Project does not exist for the caller"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val projectId = call.request.queryParameters["projectId"]
                if (projectId.isNullOrBlank()) {
                    return@delete call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "projectId")
                }
                projectService.deleteProject(customerId, projectId)
                call.respond(HttpStatusCode.OK, mapOf("status" to "success"))
            } catch (e: ProjectNotFoundException) {
                call.respondError(HttpStatusCode.NotFound, e, ProjectMessage.PROJECT_NOT_FOUND)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }
    }
}
