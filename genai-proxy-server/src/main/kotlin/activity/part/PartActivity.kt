package com.genflowly.activity.part

import com.genflowly.config.ConversationReads
import com.genflowly.config.respondLeased
import com.genflowly.Routes
import com.genflowly.activity.search.respondSearchFailure
import com.genflowly.messages.ConflictException
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.PartMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.PartScope
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CreatePartDraftRequest
import com.genflowly.models.api.CreatePartRequest
import com.genflowly.models.api.CreatePartShareRequest
import com.genflowly.models.api.SearchCustomerResponse
import com.genflowly.models.api.StatusResponse
import com.genflowly.models.api.CreatedDraftResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.PartFollowersResponse
import com.genflowly.models.api.PartListResponse
import com.genflowly.models.api.PartResponse
import com.genflowly.models.api.PartSearchResponse
import com.genflowly.models.api.SearchErrorResponse
import com.genflowly.service.ContentBlockedException
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionService
import com.genflowly.service.PartService
import com.genflowly.service.PartSnapshot
import com.genflowly.service.UserBlockedException
import com.genflowly.service.VersioningService
import com.genflowly.utils.bearerToken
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

/** Parts: start, create, list, search, read and delete. Drafts and commits go through the versioning routes as `parts`. */
fun Route.registerPartRoutes(
    partService: PartService,
    versioningService: VersioningService,
    instructionService: InstructionService,
    customerProfileService: CustomerProfileService,
    reads: ConversationReads = ConversationReads(),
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
                call.respond(partService.createPart(customerId, request.name, request.text, request.fromInstructionId, call.bearerToken()))
            }
        }

        get(Routes.PARTS, {
            tags("Parts")
            summary = "List parts"
            description = "The latest version of each part in `scope`: mine (the default), shared (shared with you " +
                "by name), library (public, up to a limit) or all; newest first. Page with `cursor` and `limit` (at most " +
                "200); a page of long parts holds fewer."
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
                call.respondLeased(reads, customerId, PartListResponse.serializer()) {
                    partService.listParts(customerId, scope, call.request.queryParameters["cursor"], limit)
                }
            }
        }

        get(Routes.SEARCH_PARTS, {
            tags("Parts")
            summary = "Search parts"
            description = "The latest version of each part in `scope` (mine, the default; shared; library; all) " +
                "that matches `q`, by meaning over the parts the caller can see, with parts not yet in the vector " +
                "index matched by keyword and listed first. A blank `q` lists the scope, newest first. At most " +
                "`limit` (default 50, at most 200)."
            request {
                queryParameter<String>("q") { required = false }
                queryParameter<String>("scope") { required = false }
                queryParameter<Int>("limit") { required = false }
            }
            response {
                code(HttpStatusCode.OK) { body<PartSearchResponse>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
                code(HttpStatusCode.Conflict) {
                    description = "Search isn't set up for this customer (code SEARCH_NOT_CONFIGURED); 'reason' " +
                        "names the missing setting: VECTOR_DB_NOT_CONFIGURED or EMBEDDING_KEY_MISSING"
                    body<SearchErrorResponse>()
                }
                code(HttpStatusCode.BadGateway) {
                    description = "The search backend failed (code SEARCH_UNAVAILABLE)"
                    body<SearchErrorResponse>()
                }
            }
        }) {
            call.parts(customerProfileService) { customerId ->
                if (!call.ensureAiDataConsent(customerProfileService)) return@parts
                val raw = call.request.queryParameters["scope"]
                val scope = PartScope.fromQuery(raw)
                    ?: return@parts call.respondMessage(HttpStatusCode.BadRequest, PartMessage.PART_SCOPE_UNKNOWN, "scope" to raw)
                val limit = call.request.queryParameters["limit"]?.toIntOrNull() ?: PartService.DEFAULT_PAGE
                try {
                    call.respondLeased(reads, customerId, PartSearchResponse.serializer()) {
                        partService.searchParts(customerId, scope, call.request.queryParameters["q"].orEmpty(), limit)
                    }
                } catch (e: Exception) {
                    if (!call.respondSearchFailure(e)) throw e
                }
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
                "instructions place it (params.names), unless `freezeOwn` and they are all yours to edit; " +
                "409 PART_DELETE_BUSY while one of them keeps being changed."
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
                try {
                    partService.deletePart(customerId, call.parameters["partId"].orEmpty(), freezeOwn)
                } catch (e: ConflictException) {
                    if (e.serverMessage != VersionMessage.VERSION_DRAFT_CHANGED) throw e
                    return@parts call.respondMessage(HttpStatusCode.Conflict, PartMessage.PART_DELETE_BUSY)
                }
                call.respond(HttpStatusCode.NoContent)
            }
        }
    }

    authenticate("auth0") {
        post(Routes.PART_SHARE, {
            tags("Parts")
            summary = "Share a part"
            description = "Shares the part with a user, or with PUBLIC to publish it to the Library. Its creator and " +
                "people it's shared with to edit may; a first share must pass the content rules (422 CONTENT_BLOCKED)."
            request { body<CreatePartShareRequest> { required = true } }
            responses<StatusResponse>()
        }) {
            call.parts(customerProfileService) { customerId ->
                val request = call.receive<CreatePartShareRequest>()
                partService.sharePart(request.partId, request.targetCustomerId, customerId, request.role)
                call.respond(HttpStatusCode.OK, StatusResponse("success"))
            }
        }

        delete(Routes.PART_SHARE, {
            tags("Parts")
            summary = "Unshare a part"
            description = "Takes a user (or PUBLIC: unpublish) off the part's shares. Anyone may take themselves off. " +
                "Their instructions that place the part keep the text they rendered with."
            request {
                queryParameter<String>("partId") { required = true }
                queryParameter<String>("targetCustomerId") { required = true }
            }
            responses<StatusResponse>()
        }) {
            call.parts(customerProfileService) { customerId ->
                val partId = call.request.queryParameters["partId"]
                val target = call.request.queryParameters["targetCustomerId"]
                if (partId.isNullOrBlank() || target.isNullOrBlank()) {
                    return@parts call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "partId, targetCustomerId")
                }
                partService.unsharePart(partId, target, customerId)
                call.respond(HttpStatusCode.OK, StatusResponse("success"))
            }
        }

        get(Routes.PART_SHARED_USERS, {
            tags("Parts")
            summary = "List who a part is shared with"
            description = "For its creator and people it's shared with to edit."
            request { queryParameter<String>("partId") { required = true } }
            responses<List<SearchCustomerResponse>>()
        }) {
            call.parts(customerProfileService) { customerId ->
                val partId = call.request.queryParameters["partId"]
                    ?: return@parts call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "partId")
                call.respond(
                    partService.getSharedUsers(customerId, partId).map {
                        SearchCustomerResponse(customerId = it.customerId, name = it.name, username = it.username ?: "", picture = it.picture, role = it.role)
                    }
                )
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
    } catch (e: UserBlockedException) {
        respondError(HttpStatusCode.Forbidden, e, ModerationMessage.BLOCKED)
    } catch (e: Exception) {
        respondInternalError(e)
    }
}
