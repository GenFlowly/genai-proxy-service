package com.genflowly.activity.desktop

import com.genflowly.Routes
import com.genflowly.messages.CodingMessage
import com.genflowly.messages.DesktopMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.McpServerRef
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.CodingReply
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.service.CodingPreferenceService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import com.genflowly.utils.isRunnerId
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.receiveText
import io.ktor.server.response.respond
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("DesktopRunnerActivity")
internal val lenientJson = Json { ignoreUnknownKeys = true }

/** The longest a runner's long poll for its next job waits, in seconds. */
const val MAX_NEXT_JOB_WAIT_SECONDS = 25

/** The most events one batch may carry: retrieval's own limit, checked before anything is kept. */
const val MAX_EVENTS_PER_BATCH = 500

/** The longest event the audit record keeps, in characters: a bigger one wouldn't fit its item. */
const val MAX_EVENT_CHARS = 300_000

/** The longest a runner waits on one call for the person's answer to a question, in seconds. */
const val MAX_ANSWER_WAIT_SECONDS = 25

/** A question's limits: its prompt and how many choices it offers. */
const val MAX_QUESTION_PROMPT_CHARS = 4_000
const val MAX_QUESTION_OPTIONS = 20

/** How a coding job ended, in its audit record. */
private const val FINISHED = "finished"
private const val FAILED = "failed"
private const val STOPPED = "stopped"

/**
 * The Mac app's runner: it registers, sends heartbeats, waits for coding jobs, and reports each
 * job's events and its result. The account comes from the sign-in, the runner from the path;
 * the retrieval server keeps the runners and jobs (CodingJobsClient), so another account's
 * runner or job is not found. With [releases], a Mac app below the release manifest's minimum
 * version is refused on every route ([DesktopVersionGate]).
 */
fun Route.registerDesktopRunnerRoutes(
    codingJobs: CodingJobsClient,
    customerProfileService: CustomerProfileService,
    audit: CodingAuditRepository? = null,
    preferences: CodingPreferenceService? = null,
    releases: DesktopReleaseService? = null,
) {
    /** The audit record follows the runner; a write that fails is logged and the runner's call still answers. */
    suspend fun audited(what: String, jobId: String, write: suspend (CodingAuditRepository) -> Unit) {
        val repository = audit ?: return
        runCatching { write(repository) }.onFailure { logger.error("Coding audit: {} for job {} failed", what, jobId, it) }
    }

    /** The run's step hears the CLI is starting; a server that can't be told doesn't hold up the start. */
    suspend fun startedOnServer(customerId: String, runnerId: String, jobId: String) {
        val told = codingJobs.start(customerId, runnerId, jobId)
        if (!told.ok) logger.warn("Coding job {}: the server wasn't told of the start ({})", jobId, told.status)
    }

    desktopRunnerRoutes(releases) {
        post(Routes.DESKTOP_RUNNERS, {
            tags("Desktop")
            summary = "Register a Mac app runner"
            description = "Registers this Mac's runner (or updates it): its id, device name, app version and " +
                "the coding agents it found. Also counts as a heartbeat."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val body = call.jsonBody() ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            val runnerId = (body["runnerId"] as? JsonPrimitive)?.contentOrNull
            if (!isRunnerId(runnerId)) {
                return@post call.respondMessage(HttpStatusCode.BadRequest, DesktopMessage.DESKTOP_RUNNER_ID_INVALID, "runnerId" to runnerId)
            }
            val reply = codingJobs.registerRunner(customerId, runnerId!!, body)
            logger.info("Runner {} registered by {} -> {}", runnerId, customerId, reply.status)
            call.relay(reply)
        }

        post(Routes.DESKTOP_HEARTBEAT, {
            tags("Desktop")
            summary = "A Mac app runner's heartbeat"
            description = "Marks the runner online, optionally with the coding agents it found now. Answers the " +
                "jobs it should stop: its jobs that were stopped or failed while it ran them."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@post
            val body = call.jsonBody() ?: JsonObject(emptyMap())
            val reply = codingJobs.heartbeat(customerId, runnerId, body)
            if (reply.status == 404) return@post call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_RUNNER_NOT_REGISTERED)
            // The jobs the runner must stop were stopped on the server (Stop, the time limit): their record ends here.
            if (reply.ok) {
                val stopped = runCatching { lenientJson.parseToJsonElement(reply.body).jsonObject["stopJobIds"] as? JsonArray }.getOrNull()
                stopped?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }?.forEach { jobId ->
                    audited("stop", jobId) { it.recordEnd(customerId, jobId, STOPPED) }
                }
            }
            call.relay(reply)
        }

        get(Routes.DESKTOP_NEXT_JOB, {
            tags("Desktop")
            summary = "Wait for the runner's next coding job"
            description = "A long poll: answers the runner's next coding job as soon as one is queued (200, now " +
                "running), or 204 after ?wait seconds (at most $MAX_NEXT_JOB_WAIT_SECONDS). 404 when this account " +
                "hasn't registered the runner."
            request { queryParameter<Int>("wait") { description = "Seconds to wait"; required = false } }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@get
            val wait = (call.request.queryParameters["wait"]?.toIntOrNull() ?: MAX_NEXT_JOB_WAIT_SECONDS)
                .coerceIn(0, MAX_NEXT_JOB_WAIT_SECONDS)
            val reply = codingJobs.nextJob(customerId, runnerId, wait)
            if (reply.status == 404) return@get call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_RUNNER_NOT_REGISTERED)
            if (reply.status == 200) {
                val job = runCatching { lenientJson.parseToJsonElement(reply.body).jsonObject }.getOrNull()
                if (job != null) audited("claim", job["jobId"]?.jsonPrimitive?.contentOrNull.orEmpty()) { it.recordClaim(customerId, runnerId, job) }
            }
            call.relay(reply)
        }

        get(Routes.DESKTOP_JOB, {
            tags("Desktop")
            summary = "A coding job's state"
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@get
            val jobId = call.parameters["jobId"].orEmpty()
            call.relay(codingJobs.job(customerId, runnerId, jobId), jobId)
        }

        post(Routes.DESKTOP_JOB_EVENTS, {
            tags("Desktop")
            summary = "Send a batch of a coding job's events"
            description = "Events carry sequence numbers from 1. A batch sent again is kept once; a batch that " +
                "skips numbers is refused with the number to send again from."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@post
            val jobId = call.parameters["jobId"].orEmpty()
            val events = call.jsonBody()?.get("events") as? JsonArray
            if (events == null || events.any { !it.hasPositiveSeq() }) {
                return@post call.respondMessage(HttpStatusCode.BadRequest, DesktopMessage.DESKTOP_EVENTS_INVALID)
            }
            if (events.size > MAX_EVENTS_PER_BATCH) {
                return@post call.respondMessage(HttpStatusCode.PayloadTooLarge, DesktopMessage.DESKTOP_EVENTS_TOO_MANY, "max" to MAX_EVENTS_PER_BATCH.toString())
            }
            if (events.any { it.toString().length > MAX_EVENT_CHARS }) {
                return@post call.respondMessage(HttpStatusCode.PayloadTooLarge, DesktopMessage.DESKTOP_EVENT_TOO_LARGE, "max" to MAX_EVENT_CHARS.toString())
            }
            // Kept before they go on to the run: when the record can't be written, the runner sends
            // the batch again, and the record keeps each event once.
            if (audit != null) {
                // Another account's job, or another runner's, keeps nothing; retrieval then answers 404.
                val kept = runCatching { audit.putEvents(customerId, runnerId, jobId, events.map { it.jsonObject }) }
                if (kept.isFailure) {
                    logger.error("Coding audit: events for job {} failed", jobId, kept.exceptionOrNull())
                    return@post call.respondMessage(HttpStatusCode.ServiceUnavailable, DesktopMessage.DESKTOP_UNAVAILABLE)
                }
            }
            call.relay(codingJobs.events(customerId, runnerId, jobId, events), jobId)
        }

        post(Routes.DESKTOP_JOB_FINISH, {
            tags("Desktop")
            summary = "Finish a coding job with its result"
            description = "Keeps the result (final answer, files changed, diff, exit status, usage) and resumes the run."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@post
            val jobId = call.parameters["jobId"].orEmpty()
            val result = call.jsonBody()?.get("result") as? JsonObject
                ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            val reply = codingJobs.finish(customerId, runnerId, jobId, result)
            if (reply.ok) audited("finish", jobId) { it.recordEnd(customerId, jobId, FINISHED, result = result) }
            call.relay(reply, jobId)
        }

        post(Routes.DESKTOP_JOB_FAIL, {
            tags("Desktop")
            summary = "Fail a coding job"
            description = "Ends the job with a failure code (and its params), and resumes the run with it."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@post
            val jobId = call.parameters["jobId"].orEmpty()
            val body = call.jsonBody()
            val code = (body?.get("code") as? JsonPrimitive)?.contentOrNull
            if (code.isNullOrBlank()) return@post call.respondMessage(HttpStatusCode.BadRequest, DesktopMessage.DESKTOP_FAIL_CODE_MISSING)
            val reply = codingJobs.fail(customerId, runnerId, jobId, code, body["params"])
            if (reply.ok) audited("fail", jobId) { it.recordEnd(customerId, jobId, FAILED, code = code, params = body["params"]) }
            call.relay(reply, jobId)
        }

        post(Routes.DESKTOP_JOB_START, {
            tags("Desktop")
            summary = "A coding job is starting on the Mac"
            description = "Just before the CLI starts: the local folder it runs in, the CLI's version, the model, " +
                "the permission level and how it was approved. Kept in the job's audit record. 404 when the " +
                "runner has no such job. mcpServers ([{kind, id}]) are the servers ticked in the run dialog when " +
                "nothing was saved: checked, kept on the job for this run, and answered as the job carries them."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@post
            val jobId = call.parameters["jobId"].orEmpty()
            val body = call.jsonBody() ?: return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_BODY)
            val job = codingJobs.job(customerId, runnerId, jobId)
            if (!job.ok) return@post call.relay(job, jobId)
            // The servers ticked in the run dialog, for this run: checked, then kept on the job.
            val ticked = (body["mcpServers"] as? JsonArray)?.mapNotNull { entry ->
                val server = entry as? JsonObject ?: return@mapNotNull null
                val kind = (server["kind"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
                val id = (server["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
                McpServerRef(kind, id)
            }
            if (!ticked.isNullOrEmpty() && preferences != null) {
                val servers = try {
                    preferences.jobServers(customerId, ticked)
                } catch (e: IllegalArgumentException) {
                    return@post call.respondError(HttpStatusCode.BadRequest, e, CodingMessage.CODING_MCP_SERVER_KIND_INVALID)
                } catch (e: IllegalStateException) {
                    return@post call.respondError(HttpStatusCode.NotFound, e, CodingMessage.CODING_MCP_SERVER_NOT_FOUND)
                }
                val kept = codingJobs.allowServers(customerId, runnerId, jobId, servers)
                if (!kept.ok) {
                    val error = runCatching { lenientJson.parseToJsonElement(kept.body).jsonObject["detail"]?.jsonObject?.get("error")?.jsonPrimitive?.contentOrNull }.getOrNull()
                    if (error == "servers already saved") return@post call.respondMessage(HttpStatusCode.Conflict, CodingMessage.CODING_MCP_SERVERS_ALREADY_SAVED)
                    return@post call.relay(kept, jobId)
                }
                audited("start", jobId) { it.recordStart(customerId, runnerId, jobId, body) }
                startedOnServer(customerId, runnerId, jobId)
                return@post call.respondText(buildJsonObject { put("mcpServers", JsonArray(servers)) }.toString(), ContentType.Application.Json)
            }
            audited("start", jobId) { it.recordStart(customerId, runnerId, jobId, body) }
            startedOnServer(customerId, runnerId, jobId)
            call.respond(HttpStatusCode.NoContent)
        }

        post(Routes.DESKTOP_JOB_QUESTIONS, {
            tags("Desktop")
            summary = "The coding agent asks the person a question"
            description = "The question goes to the chat, in the place a reply is typed. Answers its questionId; " +
                "the runner then waits for the answer on GET .../questions/{questionId}. 409 when the job isn't running."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@post
            val jobId = call.parameters["jobId"].orEmpty()
            val request = call.jsonBody()?.get("request") as? JsonObject
            if (request == null || !request.isQuestion()) {
                return@post call.respondMessage(
                    HttpStatusCode.BadRequest, DesktopMessage.DESKTOP_QUESTION_INVALID,
                    "max" to MAX_QUESTION_PROMPT_CHARS.toString(), "maxOptions" to MAX_QUESTION_OPTIONS.toString(),
                )
            }
            call.relay(codingJobs.askQuestion(customerId, runnerId, jobId, request), jobId)
        }

        get(Routes.DESKTOP_JOB_QUESTION, {
            tags("Desktop")
            summary = "Wait for the person's answer to a coding agent's question"
            description = "A long poll: 200 with the answer (reply, selections) once given, or 204 after ?wait seconds " +
                "(at most $MAX_ANSWER_WAIT_SECONDS). 410 once the job no longer waits for it (it ended, or the run was stopped)."
            request { queryParameter<Int>("wait") { description = "Seconds to wait"; required = false } }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@get
            val jobId = call.parameters["jobId"].orEmpty()
            val questionId = call.parameters["questionId"].orEmpty()
            val wait = (call.request.queryParameters["wait"]?.toIntOrNull() ?: 0).coerceIn(0, MAX_ANSWER_WAIT_SECONDS)
            call.relay(codingJobs.questionAnswer(customerId, runnerId, jobId, questionId, wait), jobId)
        }
    }
    audit?.let { registerMcpBridgeRoutes(codingJobs, customerProfileService, it, releases) }
}

private fun JsonElement.hasPositiveSeq(): Boolean =
    ((this as? JsonObject)?.get("seq") as? JsonPrimitive)?.intOrNull?.let { it >= 1 } == true

/** A coding agent's question as the runner sends it: typed, with an id to answer by, a prompt that fits, and few enough options. */
private fun JsonObject.isQuestion(): Boolean {
    val prompt = (this["prompt"] as? JsonPrimitive)?.contentOrNull
    val options = this["options"] ?: JsonArray(emptyList())
    return (this["type"] as? JsonPrimitive)?.contentOrNull == "coding_question" &&
        !(this["request_id"] as? JsonPrimitive)?.contentOrNull.isNullOrBlank() &&
        !prompt.isNullOrBlank() && prompt.length <= MAX_QUESTION_PROMPT_CHARS &&
        options is JsonArray && options.size <= MAX_QUESTION_OPTIONS && options.all { it is JsonObject }
}

internal suspend fun ApplicationCall.jsonBody(): JsonObject? = try {
    lenientJson.parseToJsonElement(receiveText()) as? JsonObject
} catch (e: Exception) {
    null
}

internal suspend fun ApplicationCall.runnerIdOrReject(): String? {
    val runnerId = parameters["runnerId"]
    if (isRunnerId(runnerId)) return runnerId
    respondMessage(HttpStatusCode.BadRequest, DesktopMessage.DESKTOP_RUNNER_ID_INVALID, "runnerId" to runnerId)
    return null
}

/** Passes a successful reply through unchanged; turns a refusal into the runner's message. */
internal suspend fun ApplicationCall.relay(reply: CodingReply, jobId: String = "") {
    if (reply.status == 204) return respond(HttpStatusCode.NoContent)
    if (reply.ok) return respondText(reply.body, ContentType.Application.Json, HttpStatusCode.fromValue(reply.status))
    val detail = runCatching { lenientJson.parseToJsonElement(reply.body).jsonObject["detail"]?.jsonObject }.getOrNull()
    val error = detail?.get("error")?.jsonPrimitive?.contentOrNull
    val status = detail?.get("status")?.jsonPrimitive?.contentOrNull ?: ""
    val (httpStatus, message, values) = when (reply.status) {
        404 -> Triple(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_JOB_NOT_FOUND, arrayOf("jobId" to jobId))
        409 -> when (error) {
            "event gap" -> Triple(
                HttpStatusCode.Conflict, DesktopMessage.DESKTOP_EVENTS_GAP,
                arrayOf("jobId" to jobId, "expectedSeq" to detail?.get("expected_seq")?.jsonPrimitive?.contentOrNull),
            )
            "job not running" -> Triple(HttpStatusCode.Conflict, DesktopMessage.DESKTOP_JOB_NOT_RUNNING, arrayOf("jobId" to jobId, "status" to status))
            else -> Triple(HttpStatusCode.Conflict, DesktopMessage.DESKTOP_JOB_ENDED, arrayOf("jobId" to jobId, "status" to status))
        }
        410 -> Triple(HttpStatusCode.Gone, DesktopMessage.DESKTOP_QUESTION_WITHDRAWN, arrayOf("jobId" to jobId))
        413 -> Triple(HttpStatusCode.PayloadTooLarge, DesktopMessage.DESKTOP_EVENTS_TOO_MANY, arrayOf("max" to detail?.get("max")?.jsonPrimitive?.contentOrNull))
        422 -> Triple(HttpStatusCode.BadRequest, DesktopMessage.DESKTOP_EVENTS_INVALID, emptyArray())
        else -> Triple(HttpStatusCode.ServiceUnavailable, DesktopMessage.DESKTOP_UNAVAILABLE as ServerMessage, emptyArray())
    }
    respondMessage(httpStatus, message, *values)
}
