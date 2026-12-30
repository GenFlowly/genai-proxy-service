package com.genflowly.activity.versioning

import com.genflowly.Routes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.VersionedType
import com.genflowly.models.api.AgentValidationErrorResponse
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.CommitResponse
import com.genflowly.models.api.DraftResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.RestoreRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.models.api.VersionDetailResponse
import com.genflowly.models.api.VersionHistoryResponse
import com.genflowly.service.ContentBlockedException
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.GraphValidationException
import com.genflowly.service.VersioningService
import com.genflowly.utils.bearerToken
import com.genflowly.utils.isDeveloperApiKey
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.config.RouteConfig
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route

/**
 * The versioning system's API, the same for every versioned item
 * ({type}: agents, instructions, memories, parts): history, one version, the
 * caller's draft, Commit and Restore.
 */
fun Route.registerVersioningRoutes(
    versioningService: VersioningService,
    customerProfileService: CustomerProfileService,
) {
    authenticate("auth0", "apiKey") {
        get(Routes.ITEM_VERSIONS, {
            tags("Versions")
            summary = "List an item's versions"
            description = "Newest first, without their contents, with the caller's draft if they have one. " +
                "Page with `before` (a version number) and `limit` (at most 100)."
            itemParameters()
            request {
                queryParameter<Int>("before") { required = false }
                queryParameter<Int>("limit") { required = false }
            }
            responses<VersionHistoryResponse>()
        }) {
            call.versioning(customerProfileService) { customerId, type, id ->
                val before = call.request.queryParameters["before"]?.toIntOrNull()
                val limit = call.request.queryParameters["limit"]?.toIntOrNull() ?: DEFAULT_PAGE
                call.respond(versioningService.history(customerId, type, id, before, limit))
            }
        }

        get(Routes.ITEM_VERSION, {
            tags("Versions")
            summary = "Get one version of an item"
            description = "The version's contents, and the item as text for comparing two versions."
            itemParameters()
            request { pathParameter<Int>("version") }
            responses<VersionDetailResponse>()
        }) {
            call.versioning(customerProfileService) { customerId, type, id ->
                val version = call.parameters["version"]?.toIntOrNull() ?: return@versioning call.respondMessage(
                    HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "version"
                )
                call.respond(versioningService.version(customerId, type, id, version))
            }
        }

        get(Routes.ITEM_DRAFT, {
            tags("Versions")
            summary = "Get your draft of an item"
            description = "Your unpublished changes, or none (you edit the published version)."
            itemParameters()
            responses<DraftResponse>()
        }) {
            call.versioning(customerProfileService) { customerId, type, id ->
                call.respond(versioningService.draft(customerId, type, id))
            }
        }

        put(Routes.ITEM_DRAFT, {
            tags("Versions")
            summary = "Save your draft of an item"
            description = "Replaces your draft at `rev` (none when null); 409 when it was saved elsewhere since."
            itemParameters()
            request { body<SaveDraftRequest> { required = true } }
            responses<DraftResponse>()
        }) {
            call.versioning(customerProfileService) { customerId, type, id ->
                call.respond(versioningService.saveDraft(customerId, type, id, call.receive<SaveDraftRequest>()))
            }
        }

        delete(Routes.ITEM_DRAFT, {
            tags("Versions")
            summary = "Discard your draft of an item"
            description = "Discards your draft at `rev`; 409 when it was saved elsewhere since, or when you have one and name none."
            itemParameters()
            request { queryParameter<Long>("rev") { required = false } }
            responses<DraftResponse>()
        }) {
            call.versioning(customerProfileService) { customerId, type, id ->
                call.respond(versioningService.discardDraft(customerId, type, id, call.draftRev()))
            }
        }

        post(Routes.ITEM_COMMIT, {
            tags("Versions")
            summary = "Commit your draft"
            description = "Makes your draft the item's next version and what chats and the apps run. " +
                "409 when a version was committed after your draft started, or the draft changed since `rev`."
            itemParameters()
            request { body<CommitRequest> { required = true } }
            responses<CommitResponse>()
        }) {
            call.versioning(customerProfileService) { customerId, type, id ->
                call.respond(versioningService.commit(customerId, type, id, call.receive<CommitRequest>(), call.bearerToken()))
            }
        }

        post(Routes.ITEM_RESTORE, {
            tags("Versions")
            summary = "Restore a version into your draft"
            description = "Puts an older version into your draft; commit it to publish it."
            itemParameters()
            request { body<RestoreRequest> { required = true } }
            responses<DraftResponse>()
        }) {
            call.versioning(customerProfileService) { customerId, type, id ->
                call.respond(versioningService.restore(customerId, type, id, call.receive<RestoreRequest>()))
            }
        }
    }
}

private const val DEFAULT_PAGE = 50

private fun RouteConfig.itemParameters() {
    request {
        pathParameter<String>("type") { description = "agents, instructions, memories or parts" }
        pathParameter<String>("entityId") { description = "The item's id" }
    }
}

private inline fun <reified T : Any> RouteConfig.responses() {
    response {
        code(HttpStatusCode.OK) { body<T>() }
        code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
        code(HttpStatusCode.Forbidden) { description = "You can read the item but not change it"; body<ErrorResponse>() }
        code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
        code(HttpStatusCode.Conflict) { description = "Changed since you read it"; body<ErrorResponse>() }
    }
}

/** The draft that the request names (`rev`), null when it names none. One that can't be read is refused, never taken for none. */
internal fun ApplicationCall.draftRev(): Long? = request.queryParameters["rev"]?.takeIf { it.isNotBlank() }
    ?.let { it.toLongOrNull() ?: invalidInput(GeneralMessage.INVALID_REQUEST_FORMAT) }

private suspend fun ApplicationCall.versioning(
    customerProfileService: CustomerProfileService,
    block: suspend (customerId: String, type: VersionedType, id: String) -> Unit,
) {
    val type = parameters["type"]?.let(VersionedType::fromPath)
        ?: return respondMessage(HttpStatusCode.BadRequest, VersionMessage.VERSION_TYPE_UNKNOWN, "type" to parameters["type"])
    // Memories are read and changed with a signed-in session only, their versions too.
    if (type == VersionedType.MEMORY && isDeveloperApiKey()) return respondMessage(HttpStatusCode.Forbidden, GeneralMessage.FORBIDDEN)
    val id = parameters["entityId"]?.takeIf { it.isNotBlank() }
        ?: return respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "entityId")
    try {
        block(requireAuthenticatedCustomerId(customerProfileService), type, id)
    } catch (e: GraphValidationException) {
        respond(HttpStatusCode.BadRequest, AgentValidationErrorResponse.of(e.issues))
    } catch (e: InvalidInputException) {
        respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
    } catch (e: NotFoundException) {
        respondError(HttpStatusCode.NotFound, e, VersionMessage.VERSION_ITEM_NOT_FOUND)
    } catch (e: ForbiddenException) {
        respondError(HttpStatusCode.Forbidden, e, VersionMessage.VERSION_NOT_EDITABLE)
    } catch (e: ConflictException) {
        respondError(HttpStatusCode.Conflict, e, VersionMessage.VERSION_DRAFT_CHANGED)
    } catch (e: ContentBlockedException) {
        respondError(HttpStatusCode.UnprocessableEntity, e, ModerationMessage.CONTENT_BLOCKED)
    } catch (e: Exception) {
        respondInternalError(e)
    }
}
