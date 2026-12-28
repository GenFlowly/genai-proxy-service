package com.genflowly.activity.coding

import com.genflowly.Routes
import com.genflowly.messages.CodingMessage
import com.genflowly.messages.respondMessage
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/** The most events one read answers. */
private const val MAX_EVENTS_PAGE = 500

/** Item attributes kept as JSON text, read back as JSON. */
private val JSON_FIELDS = setOf("usage", "git", "filesChanged", "approval", "errorParams")

/**
 * A coding job's audit record, for the person who ran it: the job (where it ran, at which level,
 * how it ended), its events page by page, and its diff. Anyone else gets 404, including the
 * viewers of a shared chat: the record is read under the caller's own account.
 */
fun Route.registerCodingJobRecordRoutes(audit: CodingAuditRepository, customerProfileService: CustomerProfileService) {
    authenticate("auth0") {
        get(Routes.CODING_JOB_RECORD, {
            tags("Coding")
            summary = "A coding job's audit record"
            description = "The job and up to ?limit (at most $MAX_EVENTS_PAGE) of its events after sequence " +
                "number ?after, as the runner sent them. nextAfter reads the next page. mcpCalls are the connector " +
                "calls it made through the MCP bridge. 404 unless the job is yours."
            request {
                queryParameter<Int>("after") { description = "Read events after this sequence number"; required = false }
                queryParameter<Int>("limit") { description = "Events per page"; required = false }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val jobId = call.parameters["jobId"].orEmpty()
            val record = audit.getJob(customerId, jobId)
                ?: return@get call.respondMessage(HttpStatusCode.NotFound, CodingMessage.CODING_JOB_NOT_FOUND, "jobId" to jobId)
            val after = call.request.queryParameters["after"]?.toIntOrNull()?.coerceAtLeast(0) ?: 0
            val limit = call.request.queryParameters["limit"]?.toIntOrNull()?.coerceIn(1, MAX_EVENTS_PAGE) ?: MAX_EVENTS_PAGE
            val page = audit.events(record, after, limit)
            val body = buildJsonObject {
                put("job", buildJsonObject { record.fields.forEach { (key, value) -> put(key, value.toJson(key)) } })
                put("events", buildJsonArray { page.events.forEach { add(Json.parseToJsonElement(it)) } })
                put("nextAfter", page.nextAfter?.let { JsonPrimitive(it) } ?: JsonNull)
                put("mcpCalls", buildJsonArray { audit.mcpCalls(record).forEach { add(Json.parseToJsonElement(it)) } })
            }
            call.respondText(body.toString(), ContentType.Application.Json)
        }

        get(Routes.CODING_JOB_DIFF, {
            tags("Coding")
            summary = "A coding job's diff"
            description = "The diff the runner sent with the job's result, byte for byte, as text. 404 unless the job is yours."
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val jobId = call.parameters["jobId"].orEmpty()
            val record = audit.getJob(customerId, jobId)
                ?: return@get call.respondMessage(HttpStatusCode.NotFound, CodingMessage.CODING_JOB_NOT_FOUND, "jobId" to jobId)
            call.respondText(audit.diff(record), ContentType.Text.Plain)
        }
    }
}

private fun AttributeValue.toJson(key: String): JsonElement = when {
    s() != null && key in JSON_FIELDS -> runCatching { Json.parseToJsonElement(s()) }.getOrElse { JsonPrimitive(s()) }
    s() != null -> JsonPrimitive(s())
    n() != null -> JsonPrimitive(n().toLong())
    bool() != null -> JsonPrimitive(bool())
    else -> JsonNull
}
