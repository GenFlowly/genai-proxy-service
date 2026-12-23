package com.genflowly.activity.part

import com.genflowly.Routes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.PartMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.PartScope
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CreatePartDraftRequest
import com.genflowly.models.api.CreatePartRequest
import com.genflowly.models.api.CreatedDraftResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.PartFollowersResponse
import com.genflowly.models.api.PartListResponse
import com.genflowly.models.api.PartResponse
import com.genflowly.service.ContentBlockedException
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionService
import com.genflowly.service.PartService
import com.genflowly.service.PartSnapshot
import com.genflowly.service.VersioningService
import com.genflowly.utils.ensureAiDataConsent
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.config.ResponsesConfig
import io.github.smiley4.ktoropenapi.config.RouteConfig
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route

/** Parts: start, create, list, read and delete. Drafts and commits go through the versioning routes as `parts`. */
fun Route.registerPartRoutes(
    partService: PartService,
    versioningService: VersioningService,
    instructionService: InstructionService,
    customerProfileService: CustomerProfileService,
) {
    authenticate("auth0", "apiKey") {
        post(Routes.CREATE_PART_DRAFT, {
            tags("Parts")
            summary = "Start a new part as a draft"
            description = "Mints the part's id and saves your draft of it (version 0, which only you see). Its first " +
                "commit through /versioning/parts makes v1; discarding the draft deletes it."
            request { body<CreatePartDraftRequest> { required = true } }
            responses<CreatedDraftResponse>()
        }) {
            call.parts(customerProfileService) { customerId ->
                if (!call.ensureAiDataConsent(customerProfileService)) return@parts
                val request = call.receive<CreatePartDraftRequest>()
                val id = partService.newId()
                versioningService.startDraft(customerId, VersionedType.PART, id, PartSnapshot(request.name.orEmpty(), request.text.orEmpty()).toJson())
                call.respond(CreatedDraftResponse(id))
            }
        }

        post(Routes.CREATE_PART, {
            tags("Parts")
            summary = "Create a part"
            description = "Makes v1 of a new part, private to you. `fromInstructionId` names the instruction " +
                "its text was selected in."
            request { body<CreatePartRequest> { required = true } }
            responses<PartResponse>()
        }) {
            call.parts(customerProfileService) { customerId ->
                if (!call.ensureAiDataConsent(customerProfileService)) return@parts
                val request = call.receive<CreatePartRequest>()
                call.respond(partService.createPart(customerId, request.name, request.text, request.fromInstructionId))
            }
        }

        get(Routes.PARTS, {
            tags("Parts")
            summary = "List parts"
            description = "The latest version of each part in `scope`: mine (the default), shared (shared with you " +
                "by name), library (public) or all; newest first. Page with `cursor` and `limit` (at most 200)."
            request {
                queryParameter<String>("scope") { required = false }
                queryParameter<String>("cursor") { required = false }
                queryParameter<Int>("limit") { required = false }
            }
            responses<PartListResponse>()
        }) {
            call.parts(customerProfileService) { customerId ->
                val raw = call.request.queryParameters["scope"]
                val scope = PartScope.fromQuery(raw)
                    ?: return@parts call.respondMessage(HttpStatusCode.BadRequest, PartMessage.PART_SCOPE_UNKNOWN, "scope" to raw)
                val limit = call.request.queryParameters["limit"]?.toIntOrNull() ?: PartService.DEFAULT_PAGE
                call.respond(partService.listParts(customerId, scope, call.request.queryParameters["cursor"], limit))
            }
        }

        get(Routes.PART, {
            tags("Parts")
            summary = "Get a part"
            description = "Its latest version."
            request { pathParameter<String>("partId") }
            responses<PartResponse>()
        }) {
            call.parts(customerProfileService) { customerId ->
                val partId = call.parameters["partId"].orEmpty()
                val part = partService.getPart(customerId, partId)
                    ?: return@parts call.respondMessage(HttpStatusCode.NotFound, PartMessage.PART_NOT_FOUND, "name" to partId)
                call.respond(part)
            }
        }

        get(Routes.PART_VERSION, {
            tags("Parts")
            summary = "Get one version of a part"
            request {
                pathParameter<String>("partId")
                queryParameter<Int>("version") { required = true }
            }
            responses<PartResponse>()
        }) {
            call.parts(customerProfileService) { customerId ->
                val partId = call.parameters["partId"].orEmpty()
                val version = call.request.queryParameters["version"]?.toIntOrNull()
                    ?: return@parts call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "version")
                val part = partService.getPartVersion(customerId, partId, version)
                    ?: return@parts call.respondMessage(HttpStatusCode.NotFound, PartMessage.PART_NOT_FOUND, "name" to partId)
                call.respond(part)
            }
        }

        get(Routes.PART_FOLLOWERS, {
            tags("Parts")
            summary = "List the instructions that use a part"
            description = "The instructions you can see that place the part, with how (follow its latest, or " +
                "pinned), how many you can't see, and the ones whose re-render to its latest was refused."
            request { pathParameter<String>("partId") }
            responses<PartFollowersResponse>()
        }) {
            call.parts(customerProfileService) { customerId ->
                val partId = call.parameters["partId"].orEmpty()
                val followers = instructionService.partFollowers(customerId, partId)
                    ?: return@parts call.respondMessage(HttpStatusCode.NotFound, PartMessage.PART_NOT_FOUND, "name" to partId)
                call.respond(followers)
            }
        }

        delete(Routes.PART, {
            tags("Parts")
            summary = "Delete a part"
            description = "Every version, draft and share of it; only its creator may. 409 PART_IN_USE while " +
                "instructions place it (params.names), unless `freezeOwn` and they are all yours to edit."
            request {
                pathParameter<String>("partId")
                queryParameter<Boolean>("freezeOwn") { required = false }
            }
            response {
                code(HttpStatusCode.NoContent) { description = "Deleted" }
                errorResponses()
            }
        }) {
            call.parts(customerProfileService) { customerId ->
                val freezeOwn = call.request.queryParameters["freezeOwn"]?.toBooleanStrictOrNull() == true
                partService.deletePart(customerId, call.parameters["partId"].orEmpty(), freezeOwn)
                call.respond(HttpStatusCode.NoContent)
            }
        }
    }
}

private inline fun <reified T : Any> RouteConfig.responses() {
    response {
        code(HttpStatusCode.OK) { body<T>() }
        errorResponses()
    }
}

private fun ResponsesConfig.errorResponses() {
    code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
    code(HttpStatusCode.Forbidden) { description = "You can read the part but not do this"; body<ErrorResponse>() }
    code(HttpStatusCode.NotFound) { description = "No such part, or you can't see it"; body<ErrorResponse>() }
    code(HttpStatusCode.Conflict) { body<ErrorResponse>() }
    code(HttpStatusCode.UnprocessableEntity) { description = "Breaks the content rules"; body<ErrorResponse>() }
}

private suspend fun ApplicationCall.parts(
    customerProfileService: CustomerProfileService,
    block: suspend (customerId: String) -> Unit,
) {
    try {
        block(requireAuthenticatedCustomerId(customerProfileService))
    } catch (e: InvalidInputException) {
        respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
    } catch (e: NotFoundException) {
        respondError(HttpStatusCode.NotFound, e, PartMessage.PART_NOT_FOUND)
    } catch (e: ForbiddenException) {
        respondError(HttpStatusCode.Forbidden, e, PartMessage.PART_DELETE_FORBIDDEN)
    } catch (e: ConflictException) {
        respondError(HttpStatusCode.Conflict, e, PartMessage.PART_IN_USE)
    } catch (e: ContentBlockedException) {
        respondError(HttpStatusCode.UnprocessableEntity, e, ModerationMessage.CONTENT_BLOCKED)
    } catch (e: Exception) {
        respondInternalError(e)
    }
}
