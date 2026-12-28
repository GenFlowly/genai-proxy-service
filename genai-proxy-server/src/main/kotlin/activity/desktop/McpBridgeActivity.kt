package com.genflowly.activity.desktop

import com.genflowly.Routes
import com.genflowly.messages.CodingMessage
import com.genflowly.messages.DesktopMessage
import com.genflowly.messages.respondMessage
import com.genflowly.providers.CodingJobsClient
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import org.slf4j.LoggerFactory
import java.time.Instant

private val logger = LoggerFactory.getLogger("McpBridgeActivity")

/** The most connector calls one coding job may make through the bridge. */
const val MAX_MCP_CALLS_PER_JOB = 200

/** The most of a call's result the CLI gets back; a longer result is cut, and says so. */
const val MAX_MCP_RESULT_CHARS = 100_000

/** The most a call's arguments may be, as JSON. */
const val MAX_MCP_ARGUMENT_CHARS = 100_000

/** What the audit record keeps of a call: its arguments, and an excerpt of its result. */
private const val RECORD_ARGUMENT_CHARS = 20_000
private const val RECORD_EXCERPT_CHARS = 2_000

/** A retrieval code for a call that got no answer, and how the runner is told. */
private val CALL_FAILURES = mapOf(
    "CODING_MCP_CONNECTOR_NOT_FOUND" to HttpStatusCode.NotFound,
    "CODING_MCP_TOOL_NOT_FOUND" to HttpStatusCode.NotFound,
    "CODING_MCP_CONNECTOR_NOT_ACTIVE" to HttpStatusCode.Conflict,
    "CODING_MCP_NOT_CONNECTED" to HttpStatusCode.Conflict,
    "CODING_MCP_KEY_NOT_FOR_ADDRESS" to HttpStatusCode.Conflict,
    "CODING_MCP_TIMEOUT" to HttpStatusCode.GatewayTimeout,
    "CODING_MCP_UNREACHABLE" to HttpStatusCode.BadGateway,
    "CODING_MCP_CALL_FAILED" to HttpStatusCode.BadGateway,
)

/** A connector a job may use: its id, and the name the person gave it. */
private data class AllowedConnector(val id: String, val name: String)

/**
 * The MCP bridge's routes for a running coding job. The runner on the Mac offers the job's allowed
 * connectors' tools to the CLI and sends each call here; the retrieval server makes it with the
 * stored key, so the key and the connector's URL never reach the Mac. Every call is checked (the
 * caller's account and runner, the job running, the connector allowed, at most
 * [MAX_MCP_CALLS_PER_JOB] calls) and kept in the job's audit record and its run. With [releases], a
 * Mac app below the release manifest's minimum version is refused ([DesktopVersionGate]).
 */
fun Route.registerMcpBridgeRoutes(
    codingJobs: CodingJobsClient,
    customerProfileService: CustomerProfileService,
    audit: CodingAuditRepository,
    releases: DesktopReleaseService? = null,
) {
    desktopRunnerRoutes(releases) {
        get(Routes.DESKTOP_JOB_MCP_TOOLS, {
            tags("Desktop")
            summary = "The connector tools a running coding job may use"
            description = "The tools of the connectors the job's coding preference allows, from the manifests " +
                "approved when they were connected. A connector that can't be used is listed under unavailable."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@get
            val jobId = call.parameters["jobId"].orEmpty()
            val job = call.runningJob(codingJobs, customerId, runnerId, jobId) ?: return@get
            val allowed = job.allowedConnectors()
            if (allowed.isEmpty()) {
                return@get call.respondText("""{"tools":[],"unavailable":[]}""", ContentType.Application.Json)
            }
            val reply = codingJobs.mcpTools(customerId, allowed.map { it.id })
            if (!reply.ok) return@get call.relay(reply, jobId)
            val listed = runCatching { lenientJson.parseToJsonElement(reply.body) as JsonObject }.getOrNull()
                ?: return@get call.respondMessage(HttpStatusCode.ServiceUnavailable, DesktopMessage.DESKTOP_UNAVAILABLE)
            val names = allowed.associate { it.id to it.name }
            val withNames = { key: String ->
                buildJsonArray {
                    (listed[key] as? JsonArray).orEmpty().forEach { entry ->
                        val item = entry as? JsonObject ?: return@forEach
                        add(JsonObject(item + ("server" to JsonPrimitive(names[item.text("connector")] ?: item.text("connector")))))
                    }
                }
            }
            val body = buildJsonObject {
                put("tools", withNames("tools"))
                put("unavailable", withNames("unavailable"))
            }
            call.respondText(body.toString(), ContentType.Application.Json)
        }

        post(Routes.DESKTOP_JOB_MCP_CALL, {
            tags("Desktop")
            summary = "Call a connector's tool for a running coding job"
            description = "Body: {connector, tool, arguments}. The retrieval server makes the call with the " +
                "connector's stored key. 200 with the result ({content, isError, truncated, chars, durationMs}); " +
                "403 when the job may not use the connector, 429 after $MAX_MCP_CALLS_PER_JOB calls, and a " +
                "coded error when the call got no answer."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val runnerId = call.runnerIdOrReject() ?: return@post
            val jobId = call.parameters["jobId"].orEmpty()
            val body = call.jsonBody()
            val connectorId = body?.text("connector").orEmpty()
            val tool = body?.text("tool").orEmpty()
            val arguments = body?.get("arguments").let { if (it == null || it is JsonNull) JsonObject(emptyMap()) else it as? JsonObject }
            if (connectorId.isBlank() || tool.isBlank() || arguments == null) {
                return@post call.respondMessage(HttpStatusCode.BadRequest, CodingMessage.CODING_MCP_CALL_INVALID)
            }
            val argumentsText = arguments.toString()
            if (argumentsText.length > MAX_MCP_ARGUMENT_CHARS) {
                return@post call.respondMessage(HttpStatusCode.PayloadTooLarge, CodingMessage.CODING_MCP_ARGUMENTS_TOO_LARGE, "max" to MAX_MCP_ARGUMENT_CHARS)
            }
            val job = call.runningJob(codingJobs, customerId, runnerId, jobId) ?: return@post
            val allowed = job.allowedConnectors().firstOrNull { it.id == connectorId }
            val server = allowed?.name ?: connectorId

            val number = try {
                audit.reserveMcpCall(customerId, jobId, MAX_MCP_CALLS_PER_JOB)
            } catch (e: Exception) {
                logger.error("MCP bridge: couldn't count job {}'s call", jobId, e)
                return@post call.respondMessage(HttpStatusCode.ServiceUnavailable, DesktopMessage.DESKTOP_UNAVAILABLE)
            } ?: run {
                if (audit.getJob(customerId, jobId) == null) return@post call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_JOB_NOT_FOUND, "jobId" to jobId)
                logger.warn("MCP bridge: job {} reached its {} calls", jobId, MAX_MCP_CALLS_PER_JOB)
                return@post call.respondMessage(HttpStatusCode.TooManyRequests, CodingMessage.CODING_MCP_CALL_LIMIT, "max" to MAX_MCP_CALLS_PER_JOB)
            }
            val refused = if (allowed == null) CodingMessage.CODING_MCP_CONNECTOR_NOT_ALLOWED.name else null
            // After the runner's last event, numbered by the call, so it sits where it happened.
            val seq = (job["lastSeq"] as? JsonPrimitive)?.intOrNull.let { it ?: 0 } + number / 1000.0
            val record = buildJsonObject {
                put("call", number)
                put("seq", seq)
                put("at", Instant.now().toString())
                put("connector", connectorId)
                put("server", server)
                put("tool", tool)
                put("arguments", argumentsText.take(RECORD_ARGUMENT_CHARS))
                if (argumentsText.length > RECORD_ARGUMENT_CHARS) put("argumentsChars", argumentsText.length)
            }
            // The call is kept before it's made: one the record can't hold, or whose job was deleted, isn't made.
            val recorded = try {
                audit.putMcpCall(customerId, jobId, number, JsonObject(record + ("status" to JsonPrimitive(if (refused != null) "refused" else "calling"))))
            } catch (e: Exception) {
                logger.error("MCP bridge: couldn't keep job {}'s call {}", jobId, number, e)
                return@post call.respondMessage(HttpStatusCode.ServiceUnavailable, DesktopMessage.DESKTOP_UNAVAILABLE)
            }
            if (!recorded) return@post call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_JOB_NOT_FOUND, "jobId" to jobId)

            val reply = codingJobs.mcpCall(customerId, runnerId, jobId, buildJsonObject {
                put("connector", connectorId)
                put("server", server)
                put("tool", tool)
                put("arguments", arguments)
                put("seq", seq)
                refused?.let { put("refused_code", it) }
            })
            if (!reply.ok) return@post call.relay(reply, jobId)
            val result = runCatching { lenientJson.parseToJsonElement(reply.body) as JsonObject }.getOrNull()
                ?: return@post call.respondMessage(HttpStatusCode.ServiceUnavailable, DesktopMessage.DESKTOP_UNAVAILABLE)
            val event = result["event"] as? JsonObject
            val durationMs = (result["durationMs"] as? JsonPrimitive)?.intOrNull ?: 0
            val code = result.text("code")
            val content = result.text("content")
            val chars = (result["chars"] as? JsonPrimitive)?.intOrNull ?: content.length
            val truncated = chars > MAX_MCP_RESULT_CHARS || content.length > MAX_MCP_RESULT_CHARS

            val kept = JsonObject(record + buildJsonObject {
                put("status", event?.text("status")?.ifBlank { null } ?: if (code.isNotBlank()) "failed" else "used")
                put("durationMs", durationMs)
                if (code.isNotBlank()) put("code", code) else {
                    put("excerpt", content.take(RECORD_EXCERPT_CHARS))
                    put("resultChars", chars)
                    put("isError", (result["isError"] as? JsonPrimitive)?.booleanOrNull == true)
                }
            })
            runCatching { audit.putMcpCall(customerId, jobId, number, kept) }
                .onFailure { logger.error("MCP bridge: couldn't keep how job {}'s call {} went", jobId, number, it) }

            if (code.isNotBlank()) {
                val message = CodingMessage.entries.firstOrNull { it.name == code } ?: CodingMessage.CODING_MCP_CALL_FAILED
                val status = if (refused != null) HttpStatusCode.Forbidden else CALL_FAILURES[code] ?: HttpStatusCode.BadGateway
                val params = (result["params"] as? JsonObject).orEmpty().mapValues { (_, v) -> (v as? JsonPrimitive)?.contentOrNull }
                return@post call.respondMessage(status, message, *(params + ("connector" to server) + ("tool" to tool)).toList().toTypedArray())
            }
            val answer = buildJsonObject {
                put("content", if (truncated) content.take(MAX_MCP_RESULT_CHARS) + "\n\n[Cut at $MAX_MCP_RESULT_CHARS of $chars characters.]" else content)
                put("isError", (result["isError"] as? JsonPrimitive)?.booleanOrNull == true)
                put("truncated", truncated)
                put("chars", chars)
                put("durationMs", durationMs)
            }
            call.respondText(answer.toString(), ContentType.Application.Json)
        }
    }
}

/** The job, when it's the caller's runner's and running; else the refusal is already answered. */
private suspend fun ApplicationCall.runningJob(codingJobs: CodingJobsClient, customerId: String, runnerId: String, jobId: String): JsonObject? {
    val reply = codingJobs.job(customerId, runnerId, jobId)
    if (!reply.ok) {
        relay(reply, jobId)
        return null
    }
    val job = runCatching { lenientJson.parseToJsonElement(reply.body) as JsonObject }.getOrNull()
    if (job == null) {
        respondMessage(HttpStatusCode.ServiceUnavailable, DesktopMessage.DESKTOP_UNAVAILABLE)
        return null
    }
    val status = job.text("status")
    if (status != CodingAuditRepository.RUNNING) {
        respondMessage(HttpStatusCode.Conflict, DesktopMessage.DESKTOP_JOB_NOT_RUNNING, "jobId" to jobId, "status" to status)
        return null
    }
    return job
}

/** The connectors the job's coding preference allows (UA-134's mcpServers, kind "connector"). */
private fun JsonObject.allowedConnectors(): List<AllowedConnector> =
    ((this["preferences"] as? JsonObject)?.get("mcpServers") as? JsonArray).orEmpty().mapNotNull { entry ->
        val server = entry as? JsonObject ?: return@mapNotNull null
        if (server.text("kind") != "connector" || server.text("id").isBlank()) return@mapNotNull null
        AllowedConnector(server.text("id"), server.text("name").ifBlank { server.text("id") })
    }.distinctBy { it.id }

private fun JsonObject.text(key: String): String = (this[key] as? JsonPrimitive)?.contentOrNull.orEmpty()

private fun JsonArray?.orEmpty(): List<JsonElement> = this ?: emptyList()

private fun JsonObject?.orEmpty(): Map<String, JsonElement> = this ?: emptyMap()
