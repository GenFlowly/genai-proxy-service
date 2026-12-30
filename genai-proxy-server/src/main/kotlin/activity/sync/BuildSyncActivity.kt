package com.genflowly.activity.sync

import com.genflowly.Routes
import com.genflowly.activity.desktop.desktopRunnerRoutes
import com.genflowly.config.ConversationReads
import com.genflowly.config.respondHeld
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.SyncMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.models.Space
import com.genflowly.models.SyncKind
import com.genflowly.service.BuildSyncService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import com.genflowly.utils.PageCursor
import com.genflowly.utils.bearerToken
import com.genflowly.utils.desktopRunnerId
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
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
    reads: ConversationReads = ConversationReads(),
) {
    desktopRunnerRoutes(releases) {
        post(Routes.SYNC_BUILD, {
            tags("Sync")
            summary = "Push the Mac's offline changes"
            description = "Body { parts[], instructions[], agents[], conversations[], messages[], projects[], pins[], tombstones[], jobs[], " +
                "connectors[], localMcpServers[], codingPreferences[], macKeys[] }: " +
                "every id a UUID the Mac made, or the server's id of a part (PRT-), an instruction (INS-) or a project (400 " +
                "SYNC_BAD_ID), at most $MAX_SYNC_ROWS_PER_TABLE rows per table and ${MAX_SYNC_PUSH_BYTES / 1024 / 1024} MB in all (413 " +
                "SYNC_TOO_LARGE). A conversation, pin, project or tombstone names its space (space: build | chat; none is build); a " +
                "message's space is its conversation's; a chat row is the account's ordinary one, read by the web and the iPhone. " +
                "Parts, then instructions ({id, updatedAt, name, snapshot}), then agents (specs) go first and come " +
                "back as partIds, instructionIds and agentIds { macId: serverId }; parts and instructions are last-writer-wins by " +
                "updatedAt for their creator or an EDIT sharee (else SYNC_FORBIDDEN), one of them or an agent that other changes kept " +
                "overtaking is SYNC_UNKNOWN_PARENT (pull, then push it again), an instruction naming a part the server " +
                "doesn't have is SYNC_UNKNOWN_PART (one the caller can't see that the instruction places stays as published, or " +
                "becomes the text it showed once it is gone from there), a pin past a part's latest version is pinned to it, and " +
                "a row whose part boxes changed so is answered in clamped; titles, projects, read marks and pins are last-writer-wins by updatedAt; messages are inserted once " +
                "after their parent (SYNC_CONVERSATION_FULL once their conversation, or the turn a reply belongs to, has reached its maximum length); a row of any table that is " +
                "larger than the database stores is refused alone with SYNC_ROW_TOO_LARGE, nothing of it kept, and the rest of the push applies; " +
                "tombstones win over edits; jobs mirror a Mac-run job's record, events and diff into the " +
                "audit record. Connectors ({id, kind: mcp|openapi, label, ref, credentialRef, headers, tools | operations, " +
                "updatedAt}), local MCP servers ({id: lms_…, name, command, args, secretNames, tools, toolsReportedAt, updatedAt}) " +
                "and coding preferences ({scope, id, level, mcpServers, updatedAt}; tombstone id {scope}#{id}) go last, " +
                "last-writer-wins by updatedAt with their own routes' checks; an mcp connector named like another server or tool " +
                "is renamed, and an openapi one is named by its spec url, in connectorIds. macKeys [{deviceId, deviceName, " +
                "localMcpServers[]}] replaces the servers that Mac holds every key of. memoryOps [{id: MEMOP#<ms>#<uuid>, op: " +
                "CREATE | SET_TEXT | SET_PLACEMENTS | DELETE, target: MEM#<uuid>, version, type, createdAt, text?, placements?, kind?, " +
                "category?, previousText?, from?, to?, sourceType?, conversationId?, messageId?, noteKey?, reason?, runId?}] apply " +
                "in createdAt order, each once by id; a later change wins and a beaten text is kept in the memory's history; an edit " +
                "of a memory the server doesn't have is SYNC_BAD_ROW on target. usage [{seq, usageDate, counters{name: number}}] " +
                "adds each row to the account's usage rollup once, by the Mac's number (seq) and its runner id in the User-Agent " +
                "(refused as SYNC_BAD_ROW on deviceId without one). Answers { cursor, agentIds, partIds, " +
                "instructionIds, connectorIds, rejected[{table, id, code, params}], clamped[{table, id, updatedAt}], usageSeq? (the " +
                "last usage row of this Mac the cloud has) }; cloudTimes: true says that every updatedAt was made with our clock's time, and an " +
                "edit of a part, an instruction or an agent then counts from it, not from its arrival; the same body twice changes nothing more."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val text = call.receiveText()
            if (text.toByteArray(Charsets.UTF_8).size > MAX_SYNC_PUSH_BYTES) return@post call.respondTooLarge()
            val body = runCatching { lenientJson.parseToJsonElement(text) as? JsonObject }.getOrNull()
                ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            if (BuildSyncService.TABLES.any { ((body[it] as? JsonArray)?.size ?: 0) > MAX_SYNC_ROWS_PER_TABLE }) return@post call.respondTooLarge()
            val result = try {
                sync.push(customerId, body, call.bearerToken(), desktopRunnerId(call.request.headers[HttpHeaders.UserAgent]))
            } catch (e: InvalidInputException) {
                return@post call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            }
            call.respondText(result.toJson().toString(), ContentType.Application.Json)
        }

        get(Routes.SYNC_BUILD, {
            tags("Sync")
            summary = "Pull the account's changes"
            description = "Everything of the account's Build and Chat spaces changed after ?since (a cursor from a push or a pull; none " +
                "reads the whole history: Build's, then Chat's), at most ?limit conversations a page and space with as many of their " +
                "messages as one page holds (a long conversation comes over several pages, its row on each): " +
                "{ cursor, hasMore, conversations[], messages[], projects[], pins[], tombstones[{table, id, space, deletedAt}], each with " +
                "space: build | chat, agents[{id, clientId, updatedAt, spec}], parts[] and instructions[] ({id, clientId, name, version, " +
                "role, creatorName, updatedAt, snapshot}) }. ?spaces=build,chat asks for the Chat space too (absent or build: the " +
                "Build space alone, as before; another value is 400 SPACE_INVALID). ?kinds=memoryOps,usage asks for the memory operation " +
                "log too (absent: neither; another value is 400 SYNC_KIND_INVALID): memoryOps[] in the shape a push sends them, one CREATE " +
                "per live memory the first time, then the operations since the cursor; usage pushes only. Chat changes are read by time; a row changed within the last " +
                "${BuildSyncService.CHAT_WATERMARK_LAG.seconds} s may come again on the next pull, last-writer-wins by updatedAt. Code " +
                "agents only; the parts and instructions the account owns or has shared with it, and every part those instructions " +
                "place. settings { hash, connectors[], connectorKeys[{credentialRef, savedAt}], localMcpServers[], codingPreferences[] } is the " +
                "whole of those (connectorKeys: every connector key the cloud has, never its value), " +
                "answered when its hash isn't ?settingsHash: a row missing from it was removed. 400 SYNC_CURSOR_INVALID for a " +
                "cursor that isn't this account's."
            request {
                queryParameter<String>("since") { description = "The cursor to continue from"; required = false }
                queryParameter<Int>("limit") { description = "Conversations per page"; required = false }
                queryParameter<String>("settingsHash") { description = "The settings snapshot's hash the Mac has"; required = false }
                queryParameter<String>("spaces") { description = "The spaces to answer, comma-separated: build (the default) and chat"; required = false }
                queryParameter<String>("kinds") { description = "What to answer beyond the rows, comma-separated: memoryOps, usage (none by default)"; required = false }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            try {
                val spaces = call.request.queryParameters["spaces"]?.split(',')?.map { it.trim() }?.filter { it.isNotEmpty() }
                    ?.map { Space.parse(it) }?.toSet()?.takeIf { it.isNotEmpty() } ?: setOf(Space.BUILD)
                reads.leased(customerId) {
                    call.respondHeld(JsonObject.serializer()) {
                        sync.pull(
                            customerId, call.request.queryParameters["since"], PageCursor.limit(call.request.queryParameters["limit"]),
                            settingsHash = call.request.queryParameters["settingsHash"], spaces = spaces,
                            kinds = SyncKind.parse(call.request.queryParameters["kinds"]),
                        )
                    }
                }
            } catch (e: InvalidInputException) {
                call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            }
        }
    }
}

private suspend fun io.ktor.server.application.ApplicationCall.respondTooLarge() = respondMessage(
    HttpStatusCode.PayloadTooLarge, SyncMessage.SYNC_TOO_LARGE,
    "maxRows" to MAX_SYNC_ROWS_PER_TABLE.toString(), "maxBytes" to (MAX_SYNC_PUSH_BYTES / 1024 / 1024).toString(),
)
