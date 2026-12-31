package com.genflowly.activity.generation

import com.genflowly.messages.TurnMessage
import com.genflowly.ResponseHeaders
import com.genflowly.Routes
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.models.retrieval.NdjsonFramer
import com.genflowly.providers.RunsClient
import com.genflowly.service.ChatKeyResolver
import com.genflowly.utils.isDeveloperApiKey
import com.genflowly.utils.redactedForLog
import com.genflowly.service.ConversationAccessDeniedException
import com.genflowly.service.ConversationOpensInMacAppException
import com.genflowly.service.ConversationService
import com.genflowly.service.ReplySaves
import com.genflowly.service.RunAnswerForbiddenException
import com.genflowly.service.TestRuns
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.requireAuthenticatedCustomerId
import com.genflowly.utils.withholdsBuildContent
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receiveText
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondText
import io.ktor.server.response.respondTextWriter
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("RunActivity")

private fun replyNotSaved() = StreamChunk.Error.of(TurnMessage.TURN_REPLY_NOT_SAVED, "not_saved")

/**
 * Durable-run client routes: reattach to an in-flight run's stream (reload
 * recovery) and resume a run paused on a human-in-the-loop interrupt.
 *
 * Authorization: the caller must be able to access the conversation whose
 * pending run this is — you may only touch a run that is the current pending run
 * of a conversation you can read/edit. A build conversation's runs answer only
 * the Mac app and developer keys; anyone else gets 403 CONVERSATION_OPENS_IN_MAC_APP.
 * A test run (agent editor Try it) has no conversation; only the customer its
 * id names may touch it ([TestRuns]). The run frames are the SAME NDJSON wire
 * protocol as generate-text-stream (via StreamChunk.toNdjsonFrame), so the web
 * app reuses its existing stream reader.
 */
fun Route.registerRunRoutes(
    runsClient: RunsClient,
    customerProfileService: CustomerProfileService,
    conversationService: ConversationService,
    engineRelay: com.genflowly.service.EngineTurnRelay? = null,
    replySaves: ReplySaves = ReplySaves(),
    exchangeSideEffects: com.genflowly.service.ExchangeSideEffects? = null,
) {
    authenticate("auth0", "apiKey") {
        get(Routes.REATTACH_RUN, {
            tags("Generation")
            summary = "Reattach to an in-flight durable run's stream"
            description = "Relays the run's remaining events as the same NDJSON frames as " +
                    "generate-text-stream, replaying from ?fromSeq. Used after a page reload to " +
                    "resume watching a response whose durable run is still generating."
            request {
                queryParameter<String>("conversationId") { description = "Conversation the run belongs to; omitted for a test run"; required = false }
                queryParameter<Long>("fromSeq") { description = "Resume after this event seq (default 0)"; required = false }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runId = call.parameters["runId"]
            val conversationId = call.request.queryParameters["conversationId"]
            val fromSeq = call.request.queryParameters["fromSeq"]?.toLongOrNull() ?: 0L
            if (runId.isNullOrBlank()) {
                call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "runId")
                return@get
            }
            // A run the engine path started: its owner is in its id and there is no conversation (UA-583).
            if (engineRelay != null && com.genflowly.service.EngineRuns.isEngineRun(runId)) {
                if (!com.genflowly.service.EngineRuns.belongsTo(runId, customerId)) {
                    call.respondMessage(HttpStatusCode.NotFound, GenerationMessage.GENERATION_RUN_NOT_FOUND)
                    return@get
                }
                call.response.header(HttpHeaders.CacheControl, "no-cache, no-transform")
                call.response.header(HttpHeaders.Connection, "keep-alive")
                call.response.header(ResponseHeaders.ACCEL_BUFFERING, "no")
                val relayed = engineRelay.reattach(com.genflowly.providers.EngineIdentity(customerId), runId, fromSeq)
                if (relayed == null) {
                    call.respondMessage(HttpStatusCode.NotFound, GenerationMessage.GENERATION_RUN_NOT_FOUND)
                    return@get
                }
                // The caller's own conversation names the reply until it is stored. Who asked for it may be gone, so this stream says so too.
                val reply = conversationId?.takeIf { it.isNotBlank() }?.let { conversationService.replyOfRun(customerId, it, runId) }
                if (call.relayFrames(relayed.frames) && relayed.replyStored && reply != null) {
                    exchangeSideEffects?.replySaved(customerId, conversationId, reply)
                }
                return@get
            }
            val isTestRun = TestRuns.isTestRun(runId)
            // Whose turn started the run, as recorded when it started: they
            // watch it whole, anyone else through nonAuthorFrame.
            var turnAuthor = customerId
            // The account the run ran as: the engine serves a run only to it, and a
            // shared conversation's runs are its owner's.
            var runOwner = customerId
            if (isTestRun) {
                if (!TestRuns.belongsTo(runId, customerId)) {
                    call.respondMessage(HttpStatusCode.NotFound, GenerationMessage.GENERATION_RUN_NOT_FOUND)
                    return@get
                }
            } else {
                if (conversationId.isNullOrBlank()) {
                    call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "conversationId")
                    return@get
                }
                val pending = try {
                    conversationService.pendingRunIdsIfAccessible(
                        conversationId, customerId, withholdBuildContent = call.withholdsBuildContent()
                    )
                } catch (e: ConversationAccessDeniedException) {
                    call.respondMessage(HttpStatusCode.Forbidden, GeneralMessage.ACCESS_DENIED)
                    return@get
                } catch (e: ConversationOpensInMacAppException) {
                    call.respondError(HttpStatusCode.Forbidden, e, ConversationMessage.CONVERSATION_OPENS_IN_MAC_APP)
                    return@get
                }
                if (runId !in pending.runIds) {
                    // To a client the 404 says that the reply is saved. One that isn't ends as its own stream did,
                    // without an event number: by that the apps know that nothing of the run came before it.
                    if (replySaves.isLost(runId, conversationId)) {
                        call.respondText(NdjsonFramer().done("error", replyNotSaved()), ContentType.Text.Plain)
                        return@get
                    }
                    call.respondMessage(HttpStatusCode.NotFound, GenerationMessage.GENERATION_RUN_NOT_ACTIVE)
                    return@get
                }
                runOwner = pending.owner
                turnAuthor = pending.authorOf(runId)
            }
            val redactForViewer = turnAuthor != customerId
            call.response.header(HttpHeaders.CacheControl, "no-cache, no-transform")
            call.response.header(HttpHeaders.Connection, "keep-alive")
            call.response.header(ResponseHeaders.ACCEL_BUFFERING, "no")
            call.respondTextWriter(contentType = ContentType.Text.Plain) {
                val framer = NdjsonFramer()
                try {
                    write(" ")  // heartbeat so the client sees TTFB immediately
                    flush()
                    runsClient.streamRun(runOwner, runId, fromSeq).collect { received ->
                        // The same vendor-detail scrub as the live relay: a
                        // reconnecting client is no more entitled to the
                        // vendor's words (which can quote the key) than the
                        // first connection was.
                        val chunk = ChatKeyResolver.scrub(received)
                        val safeChunk = if (redactForViewer) nonAuthorFrame(chunk) else chunk
                        safeChunk?.let(framer::frame)?.let { write(it); flush() }
                    }
                    // Terminal frame so a client reconnecting via reattach can
                    // tell the relay actually reached the run's end, not just
                    // that this connection happened to close.
                    val lost = conversationId != null && replySaves.isLost(runId, conversationId)
                    write(if (lost) framer.done("error", replyNotSaved()) else framer.done("ok"))
                    flush()
                } catch (e: java.io.IOException) {
                    logger.warn("Reattach stream closed by client: {}", e.message)
                } catch (e: Exception) {
                    logger.error("Error during reattach stream for run {}", runId, e.redactedForLog())
                    runCatching { write(framer.done("error", StreamChunk.Error.of(TurnMessage.TURN_FAILED, "exception"))); flush() }
                }
            }
        }

        post(Routes.RESUME_RUN, {
            tags("Generation")
            summary = "Resume a durable run paused for human/client input"
            description = "Delivers the reply (raw JSON body) to a run paused on an in-graph " +
                    "interrupt(); the run resumes from its checkpoint. A developer API key may not answer a run " +
                    "a Mac app or a test started (403 GENERATION_RUN_ANSWER_NEEDS_SESSION): its answer may approve " +
                    "a Coding step on the user's Mac."
            request {
                queryParameter<String>("conversationId") { description = "Conversation the run belongs to; omitted for a test run"; required = false }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runId = call.parameters["runId"]
            val conversationId = call.request.queryParameters["conversationId"]
            if (runId.isNullOrBlank()) {
                call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "runId")
                return@post
            }
            val body = call.receiveText()
            var runOwner = customerId
            if (call.isDeveloperApiKey() && (com.genflowly.service.EngineRuns.isEngineRun(runId) || TestRuns.isTestRun(runId))) {
                call.respondMessage(HttpStatusCode.Forbidden, GenerationMessage.GENERATION_RUN_ANSWER_NEEDS_SESSION)
                return@post
            }
            if (engineRelay != null && com.genflowly.service.EngineRuns.isEngineRun(runId)) {
                if (!com.genflowly.service.EngineRuns.belongsTo(runId, customerId)) {
                    call.respondMessage(HttpStatusCode.NotFound, GenerationMessage.GENERATION_RUN_NOT_FOUND)
                    return@post
                }
            } else if (TestRuns.isTestRun(runId)) {
                if (!TestRuns.belongsTo(runId, customerId)) {
                    call.respondMessage(HttpStatusCode.NotFound, GenerationMessage.GENERATION_RUN_NOT_FOUND)
                    return@post
                }
            } else {
                if (conversationId.isNullOrBlank()) {
                    call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "conversationId")
                    return@post
                }
                val pending = try {
                    conversationService.pendingRunIdsIfCanAnswer(
                        conversationId, customerId, withholdBuildContent = call.withholdsBuildContent()
                    )
                } catch (e: ConversationAccessDeniedException) {
                    call.respondMessage(HttpStatusCode.Forbidden, GeneralMessage.ACCESS_DENIED)
                    return@post
                } catch (e: RunAnswerForbiddenException) {
                    call.respondMessage(HttpStatusCode.Forbidden, GenerationMessage.GENERATION_RUN_ANSWER_FORBIDDEN)
                    return@post
                } catch (e: ConversationOpensInMacAppException) {
                    call.respondError(HttpStatusCode.Forbidden, e, ConversationMessage.CONVERSATION_OPENS_IN_MAC_APP)
                    return@post
                }
                if (runId !in pending.runIds) {
                    call.respondMessage(HttpStatusCode.NotFound, GenerationMessage.GENERATION_RUN_NOT_ACTIVE)
                    return@post
                }
                if (call.isDeveloperApiKey() && runId in pending.macRunIds) {
                    call.respondMessage(HttpStatusCode.Forbidden, GenerationMessage.GENERATION_RUN_ANSWER_NEEDS_SESSION)
                    return@post
                }
                runOwner = pending.owner
            }
            val ok = runsClient.resumeRun(runOwner, runId, body.ifBlank { "{}" })
            logger.info("Resume run {} by {} -> {}", runId, customerId, ok)
            call.respond(if (ok) HttpStatusCode.OK else HttpStatusCode.InternalServerError, mapOf("resumed" to ok))
        }
    }
}

/**
 * What someone other than the turn's author sees of a run they watch live:
 * an allowlist, so a frame type the engine adds later stays hidden. They get
 * the reply's text as it streams (and its resets), how it ended, the run's
 * position, keepalives, and a failure as the generic TURN_FAILED; the rest
 * (the activity log, whose tool steps carry calls' arguments, result
 * excerpts and file keys, coding steps and approval questions; tool calls;
 * input requests; sources; generated files; usage) is the author's. The
 * finished reply reaches them through the shared view
 * ([com.genflowly.utils.SharedMessageView]) when they reload it.
 */
internal fun nonAuthorFrame(chunk: StreamChunk): StreamChunk? = when (chunk) {
    is StreamChunk.Content, StreamChunk.ContentReset, StreamChunk.RunRestarted, is StreamChunk.StopReason,
    is StreamChunk.RunStarted, is StreamChunk.Position, StreamChunk.KeepAlive -> chunk
    is StreamChunk.Error -> StreamChunk.Error.of(TurnMessage.TURN_FAILED, chunk.errorType ?: "error")
    is StreamChunk.Activity, is StreamChunk.ActivityDetail, is StreamChunk.ToolCalls, is StreamChunk.GeneratedArtifacts,
    is StreamChunk.WebSources, is StreamChunk.Usage, is StreamChunk.AwaitingInput -> null
}
