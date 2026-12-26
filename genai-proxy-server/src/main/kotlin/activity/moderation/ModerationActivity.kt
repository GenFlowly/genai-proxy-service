package com.genflowly.activity.moderation

import com.genflowly.Routes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.ReportMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.CreateBlockRequest
import com.genflowly.models.api.CreateContentReportRequest
import com.genflowly.models.api.CreateContentReportResponse
import com.genflowly.models.api.ReportedEntityType
import com.genflowly.models.api.StatusResponse
import com.genflowly.service.BlockService
import com.genflowly.service.BlockedItem
import com.genflowly.service.BlockTargetNotFoundException
import com.genflowly.service.ContentReportService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ReportNotAllowedException
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.auth.authenticate
import io.ktor.server.plugins.BadRequestException
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.SerializationException

/** Report and Block for people using the apps. JWT-only and left out of the public API docs. */
fun Route.registerModerationRoutes(
    contentReportService: ContentReportService,
    blockService: BlockService,
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0") {
        post(Routes.REPORTS, { hidden = true }) {
            call.handleModerationErrors("create report") {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val request = call.receive<CreateContentReportRequest>()
                val created = contentReportService.createReport(customerId, request)
                call.respond(CreateContentReportResponse(created))
            }
        }

        get(Routes.SHARED_ITEM_OWNER, { hidden = true }) {
            call.handleModerationErrors("get shared item owner") {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val entityId = call.request.queryParameters["entityId"]
                val entityType = call.request.queryParameters["entityType"]
                    ?.let { runCatching { ReportedEntityType.valueOf(it) }.getOrNull() }
                if (entityId.isNullOrBlank() || entityType == null) {
                    return@handleModerationErrors call.respondMessage(
                        HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "entityId, entityType"
                    )
                }
                call.respond(contentReportService.ownerOfSharedItem(customerId, entityType, entityId))
            }
        }

        get(Routes.BLOCKS, { hidden = true }) {
            call.handleModerationErrors("list blocks") {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                call.respond(blockService.blockedUsers(customerId))
            }
        }

        post(Routes.BLOCKS, { hidden = true }) {
            call.handleModerationErrors("create block") {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val request = call.receive<CreateBlockRequest>()
                val entityType = request.entityType
                val entityId = request.entityId
                val target = request.targetCustomerId?.takeIf { it.isNotBlank() }
                val item = when {
                    entityType != null && !entityId.isNullOrBlank() -> BlockedItem(entityType, entityId)
                    target != null && BlockedItem.isStandIn(target) -> BlockedItem.fromStandIn(target)
                        ?: return@handleModerationErrors call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST)
                    else -> null
                }
                if (item != null) {
                    val owner = contentReportService.ownerToBlock(customerId, item.entityType, item.entityId)
                    blockService.block(customerId, owner, via = item)
                } else {
                    val blocked = target ?: return@handleModerationErrors call.respondMessage(
                        HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "targetCustomerId, or entityType and entityId"
                    )
                    blockService.block(customerId, blocked)
                }
                call.respond(StatusResponse("success"))
            }
        }

        // A block made from an item is lifted by the item: its owner's id was never the caller's to send.
        delete(Routes.BLOCKS, { hidden = true }) {
            call.handleModerationErrors("delete block by item") {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val entityType = call.request.queryParameters["entityType"]
                    ?.let { runCatching { ReportedEntityType.valueOf(it) }.getOrNull() }
                val entityId = call.request.queryParameters["entityId"]
                if (entityType == null || entityId.isNullOrBlank()) {
                    return@handleModerationErrors call.respondMessage(
                        HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "entityType, entityId"
                    )
                }
                blockService.unblockByItem(customerId, BlockedItem(entityType, entityId))
                call.respond(StatusResponse("success"))
            }
        }

        // Installed apps lift a block made from an item by the stand-in GET /blocks listed for its id.
        delete(Routes.BLOCK, { hidden = true }) {
            call.handleModerationErrors("delete block") {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val blocked = call.parameters["customerId"].orEmpty()
                if (BlockedItem.isStandIn(blocked)) {
                    val item = BlockedItem.fromStandIn(blocked)
                        ?: return@handleModerationErrors call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST)
                    blockService.unblockByItem(customerId, item)
                } else {
                    blockService.unblock(customerId, blocked)
                }
                call.respond(StatusResponse("success"))
            }
        }
    }
}

private suspend inline fun ApplicationCall.handleModerationErrors(action: String, block: () -> Unit) {
    try {
        block()
    } catch (e: ReportNotAllowedException) {
        respondError(HttpStatusCode.Forbidden, e, ReportMessage.REPORT_NOT_ALLOWED)
    } catch (e: BlockTargetNotFoundException) {
        respondError(HttpStatusCode.NotFound, e, ReportMessage.REPORT_BLOCK_TARGET_NOT_FOUND)
    } catch (e: IllegalArgumentException) {
        respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
    } catch (e: SerializationException) {
        respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
    } catch (e: BadRequestException) {
        respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
    } catch (e: IllegalStateException) {
        // requireAuthenticatedCustomerId already responded (403)
    } catch (e: Exception) {
        respondInternalError(e)
    }
}
