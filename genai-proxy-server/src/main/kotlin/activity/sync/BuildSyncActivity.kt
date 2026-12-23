package com.genflowly.activity.sync

import com.genflowly.Routes
import com.genflowly.activity.desktop.desktopRunnerRoutes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.SyncMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.service.BuildSyncService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import com.genflowly.utils.PageCursor
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receiveText
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

/** The most a push may carry: bytes in all, and rows in any one table. */
const val MAX_SYNC_PUSH_BYTES = 5 * 1024 * 1024
const val MAX_SYNC_ROWS_PER_TABLE = 500

private val lenientJson = Json { ignoreUnknownKeys = true }

/**
 * The Mac app's Build sync (BuildSyncService): a push of what it wrote offline and a pull of
 * what changed on the account. Signed in like the runner's routes, and refused the same way
 * below the Mac app's minimum version (426 DESKTOP_UPDATE_REQUIRED).
 */
fun Route.registerBuildSyncRoutes(
    sync: BuildSyncService,
    customerProfileService: CustomerProfileService,
    releases: DesktopReleaseService? = null,
) {
    desktopRunnerRoutes(releases) {
        post(Routes.SYNC_BUILD, {
            tags("Sync")
            summary = "Push the Mac's offline Build changes"
            description = "Body { agents[], conversations[], messages[], projects[], pins[], tombstones[], jobs[] }: every id a UUID " +
                "the Mac made (400 SYNC_BAD_ID), at most $MAX_SYNC_ROWS_PER_TABLE rows per table and ${MAX_SYNC_PUSH_BYTES / 1024 / 1024} MB in " +
                "all (413 SYNC_TOO_LARGE). Agents (specs) go first and come back as agentIds { macId: serverId }; titles, " +
                "projects, read marks and pins are last-writer-wins by updatedAt; messages are inserted once after their " +
                "parent; tombstones win over edits; jobs mirror a Mac-run job's record, events and diff into the audit " +
                "record. Answers { cursor, agentIds, rejected[{table, id, code, params}], clamped[{table, id, updatedAt}] }; " +
                "the same body twice changes nothing more."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val text = call.receiveText()
            if (text.toByteArray(Charsets.UTF_8).size > MAX_SYNC_PUSH_BYTES) return@post call.respondTooLarge()
            val body = runCatching { lenientJson.parseToJsonElement(text) as? JsonObject }.getOrNull()
                ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            if (BuildSyncService.TABLES.any { ((body[it] as? JsonArray)?.size ?: 0) > MAX_SYNC_ROWS_PER_TABLE }) return@post call.respondTooLarge()
            val result = try {
                sync.push(customerId, body)
            } catch (e: InvalidInputException) {
                return@post call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            }
            call.respondText(result.toJson().toString(), ContentType.Application.Json)
        }

        get(Routes.SYNC_BUILD, {
            tags("Sync")
            summary = "Pull the account's Build changes"
            description = "Everything of the account's build space changed after ?since (a cursor from a push or a pull; none " +
                "reads the whole history), at most ?limit conversations a page with their messages: { cursor, hasMore, " +
                "conversations[], messages[], projects[], pins[], tombstones[{table, id, deletedAt}], agents[{id, clientId, updatedAt, " +
                "spec}] }. Code agents only. 400 SYNC_CURSOR_INVALID for a cursor that isn't this account's."
            request {
                queryParameter<String>("since") { description = "The cursor to continue from"; required = false }
                queryParameter<Int>("limit") { description = "Conversations per page"; required = false }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val page = try {
                sync.pull(customerId, call.request.queryParameters["since"], PageCursor.limit(call.request.queryParameters["limit"]))
            } catch (e: InvalidInputException) {
                return@get call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            }
            call.respondText(page.toString(), ContentType.Application.Json)
        }
    }
}

private suspend fun io.ktor.server.application.ApplicationCall.respondTooLarge() = respondMessage(
    HttpStatusCode.PayloadTooLarge, SyncMessage.SYNC_TOO_LARGE,
    "maxRows" to MAX_SYNC_ROWS_PER_TABLE.toString(), "maxBytes" to (MAX_SYNC_PUSH_BYTES / 1024 / 1024).toString(),
)
