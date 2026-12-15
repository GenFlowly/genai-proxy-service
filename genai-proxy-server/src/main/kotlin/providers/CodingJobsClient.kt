package com.genflowly.providers

import io.ktor.client.HttpClient
import io.ktor.client.plugins.timeout
import io.ktor.client.request.get
import io.ktor.client.request.parameter
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import mu.KLogger

/** A reply from the retrieval server's coding API: its status and raw JSON body. */
data class CodingReply(val status: Int, val body: String) {
    val ok: Boolean get() = status in 200..299
}

/**
 * Client for the retrieval server's coding job API (retrieval-server/routes/coding.py). The
 * proxy has already authenticated the person; every call carries their customer id and, for a
 * runner's own calls, its runner id, so another account's runner or job is simply not found.
 * Job and runner objects come back in the runner's shape and are passed through unchanged.
 */
class CodingJobsClient(
    private val logger: KLogger,
    private val json: Json,
    private val httpClient: HttpClient,
    private val retrievalServerUrl: String,
) {
    suspend fun registerRunner(customerId: String, runnerId: String, body: JsonObject): CodingReply =
        post("/coding/runners/register", runnerBody(customerId, runnerId, body))

    suspend fun heartbeat(customerId: String, runnerId: String, body: JsonObject): CodingReply =
        post("/coding/runners/heartbeat", runnerBody(customerId, runnerId, body))

    /** Waits up to [waitSeconds] for the runner's next job: 200 with the job, or 204. */
    suspend fun nextJob(customerId: String, runnerId: String, waitSeconds: Int): CodingReply = call {
        val response = httpClient.get("$retrievalServerUrl/coding/runners/next-job") {
            parameter("customer_id", customerId)
            parameter("runner_id", runnerId)
            parameter("wait", waitSeconds)
            timeout { requestTimeoutMillis = (waitSeconds + 15) * 1000L }
        }
        CodingReply(response.status.value, response.bodyAsText())
    }

    suspend fun job(customerId: String, runnerId: String, jobId: String): CodingReply = call {
        val response = httpClient.get("$retrievalServerUrl/coding/jobs/$jobId") {
            parameter("customer_id", customerId)
            parameter("runner_id", runnerId)
        }
        CodingReply(response.status.value, response.bodyAsText())
    }

    suspend fun events(customerId: String, runnerId: String, jobId: String, events: JsonElement): CodingReply =
        post("/coding/jobs/$jobId/events", buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
            put("events", events)
        })

    suspend fun finish(customerId: String, runnerId: String, jobId: String, result: JsonElement): CodingReply =
        post("/coding/jobs/$jobId/finish", buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
            put("result", result)
        })

    suspend fun fail(customerId: String, runnerId: String, jobId: String, code: String, params: JsonElement?): CodingReply =
        post("/coding/jobs/$jobId/fail", buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
            put("code", code)
            if (params != null) put("params", params)
        })

    /** The MCP servers the run dialog chose, kept on the running job for this run (the bridge allows them). */
    suspend fun allowServers(customerId: String, runnerId: String, jobId: String, servers: List<JsonObject>): CodingReply =
        post("/coding/jobs/$jobId/servers", buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
            put("mcp_servers", JsonArray(servers))
        })

    /** The tools of these connectors, from the manifests approved when they were connected. */
    suspend fun mcpTools(customerId: String, connectors: List<String>): CodingReply =
        post("/coding/mcp/tools", buildJsonObject {
            put("customer_id", customerId)
            put("connectors", JsonArray(connectors.map { JsonPrimitive(it) }))
        })

    /**
     * One connector call for a running job, made with the stored key (or recorded as refused, with
     * [refusedCode]). Waits for the connector's own timeout, which is at most two minutes.
     */
    suspend fun mcpCall(customerId: String, runnerId: String, jobId: String, call: JsonObject): CodingReply = call {
        val response = httpClient.post("$retrievalServerUrl/coding/jobs/$jobId/mcp/call") {
            contentType(ContentType.Application.Json)
            setBody(json.encodeToString(JsonObject.serializer(), JsonObject(call + mapOf(
                "customer_id" to JsonPrimitive(customerId),
                "runner_id" to JsonPrimitive(runnerId),
            ))))
            timeout { requestTimeoutMillis = 150_000L }
        }
        CodingReply(response.status.value, response.bodyAsText())
    }

    private suspend fun post(path: String, body: JsonObject): CodingReply = call {
        val response = httpClient.post("$retrievalServerUrl$path") {
            contentType(ContentType.Application.Json)
            setBody(json.encodeToString(JsonObject.serializer(), body))
        }
        CodingReply(response.status.value, response.bodyAsText())
    }

    private suspend fun call(block: suspend () -> CodingReply): CodingReply = try {
        block()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        logger.warn(e) { "Coding API call failed" }
        CodingReply(503, "")
    }

    companion object {
        /** The runner's body for the retrieval server. `jobId` (the job it holds, null for none) only when the app sent it. */
        internal fun runnerBody(customerId: String, runnerId: String, body: JsonObject) = buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
            body["deviceName"]?.let { put("device_name", it) }
            body["appVersion"]?.let { put("app_version", it) }
            body["adapters"]?.let { put("adapters", it) }
            body["jobId"]?.let { put("job_id", it) }
        }
    }
}
