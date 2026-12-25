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
import io.ktor.http.isSuccess
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import mu.KLogger

/** What deleting an account's coding records removed from the retrieval server. */
data class CodingDeletion(val jobs: Int, val runners: Int)

/** A reply from the retrieval server's coding API: its status and raw JSON body. */
data class CodingReply(val status: Int, val body: String) {
    val ok: Boolean get() = status in 200..299
}

/**
 * Client for the retrieval server's coding job API (genai-engine/routes/coding.py). The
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
        post("/coding/runners/register", customerId, runnerId, runnerBody(customerId, runnerId, body))

    suspend fun heartbeat(customerId: String, runnerId: String, body: JsonObject): CodingReply =
        post("/coding/runners/heartbeat", customerId, runnerId, runnerBody(customerId, runnerId, body))

    /** Waits up to [waitSeconds] for the runner's next job: 200 with the job, or 204. */
    suspend fun nextJob(customerId: String, runnerId: String, waitSeconds: Int): CodingReply = call {
        val response = httpClient.get("$retrievalServerUrl/coding/runners/next-job") {
            engineCustomer(customerId)
            engineRunner(runnerId)
            parameter("customer_id", customerId)
            parameter("runner_id", runnerId)
            parameter("wait", waitSeconds)
            timeout { requestTimeoutMillis = (waitSeconds + 15) * 1000L }
        }
        CodingReply(response.status.value, response.bodyAsText())
    }

    suspend fun job(customerId: String, runnerId: String, jobId: String): CodingReply = call {
        val response = httpClient.get("$retrievalServerUrl/coding/jobs/$jobId") {
            engineCustomer(customerId)
            engineRunner(runnerId)
            parameter("customer_id", customerId)
            parameter("runner_id", runnerId)
        }
        CodingReply(response.status.value, response.bodyAsText())
    }

    suspend fun events(customerId: String, runnerId: String, jobId: String, events: JsonElement): CodingReply =
        post("/coding/jobs/$jobId/events", customerId, runnerId, buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
            put("events", events)
        })

    suspend fun finish(customerId: String, runnerId: String, jobId: String, result: JsonElement): CodingReply =
        post("/coding/jobs/$jobId/finish", customerId, runnerId, buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
            put("result", result)
        })

    suspend fun fail(customerId: String, runnerId: String, jobId: String, code: String, params: JsonElement?): CodingReply =
        post("/coding/jobs/$jobId/fail", customerId, runnerId, buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
            put("code", code)
            if (params != null) put("params", params)
        })

    /** The Mac approved the run and its CLI is starting: the job's step says so in the chat. */
    suspend fun start(customerId: String, runnerId: String, jobId: String): CodingReply =
        post("/coding/jobs/$jobId/start", customerId, runnerId, buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
        })

    /** A question the coding agent asks the person, put to them in the chat: 200 with its questionId. */
    suspend fun askQuestion(customerId: String, runnerId: String, jobId: String, request: JsonElement): CodingReply =
        post("/coding/jobs/$jobId/questions", customerId, runnerId, buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
            put("request", request)
        })

    /** Waits up to [waitSeconds] for the person's answer: 200 with it, 204 while they haven't, 410 once the job no longer waits. */
    suspend fun questionAnswer(customerId: String, runnerId: String, jobId: String, questionId: String, waitSeconds: Int): CodingReply = call {
        val response = httpClient.get("$retrievalServerUrl/coding/jobs/$jobId/questions/$questionId") {
            engineCustomer(customerId)
            engineRunner(runnerId)
            parameter("customer_id", customerId)
            parameter("runner_id", runnerId)
            parameter("wait", waitSeconds)
            timeout { requestTimeoutMillis = (waitSeconds + 15) * 1000L }
        }
        CodingReply(response.status.value, response.bodyAsText())
    }

    /** The MCP servers the run dialog chose, kept on the running job for this run (the bridge allows them). */
    suspend fun allowServers(customerId: String, runnerId: String, jobId: String, servers: List<JsonObject>): CodingReply =
        post("/coding/jobs/$jobId/servers", customerId, runnerId, buildJsonObject {
            put("customer_id", customerId)
            put("runner_id", runnerId)
            put("mcp_servers", JsonArray(servers))
        })

    /** The tools of these connectors, from the manifests approved when they were connected. */
    suspend fun mcpTools(customerId: String, connectors: List<String>): CodingReply =
        post("/coding/mcp/tools", customerId, null, buildJsonObject {
            put("customer_id", customerId)
            put("connectors", JsonArray(connectors.map { JsonPrimitive(it) }))
        })

    /**
     * One connector call for a running job, made with the stored key (or recorded as refused, with
     * [refusedCode]). Waits for the connector's own timeout, which is at most two minutes.
     */
    suspend fun mcpCall(customerId: String, runnerId: String, jobId: String, call: JsonObject): CodingReply = call {
        val response = httpClient.post("$retrievalServerUrl/coding/jobs/$jobId/mcp/call") {
            engineCustomer(customerId)
            engineRunner(runnerId)
            contentType(ContentType.Application.Json)
            setBody(json.encodeToString(JsonObject.serializer(), JsonObject(call + mapOf(
                "customer_id" to JsonPrimitive(customerId),
                "runner_id" to JsonPrimitive(runnerId),
            ))))
            timeout { requestTimeoutMillis = 150_000L }
        }
        CodingReply(response.status.value, response.bodyAsText())
    }

    /**
     * Deletes the coding jobs of these chats, whoever ran them (a shared chat's editors' too), for
     * their owner [customerId]; how many. Throws when the retrieval server could not, so the purge retries.
     */
    suspend fun deleteConversationJobs(customerId: String, conversationIds: Collection<String>): Int =
        conversationIds.distinct().chunked(MAX_IDS_PER_DELETE).sumOf { ids ->
            deletion("/coding/delete-conversation-jobs", customerId, buildJsonObject {
                put("customer_id", customerId)
                put("conversation_ids", JsonArray(ids.map { JsonPrimitive(it) }))
            }).int("deleted")
        }

    /** Deletes [customerId]'s coding jobs of these runs (test runs); how many. Throws when it could not. */
    suspend fun deleteRunJobs(customerId: String, runIds: Collection<String>): Int =
        runIds.distinct().chunked(MAX_IDS_PER_DELETE).sumOf { ids ->
            deletion("/coding/delete-run-jobs", customerId, buildJsonObject {
                put("customer_id", customerId)
                put("run_ids", JsonArray(ids.map { JsonPrimitive(it) }))
            }).int("deleted")
        }

    /**
     * Deletes every coding job [customerId] ran, in any chat, and its runners (each Mac's name, app
     * version and coding agents); how many of each. Throws when it could not.
     */
    suspend fun deleteCustomer(customerId: String): CodingDeletion {
        val reply = deletion("/coding/delete-customer", customerId, buildJsonObject { put("customer_id", customerId) })
        return CodingDeletion(reply.int("jobs"), reply.int("runners"))
    }

    private suspend fun deletion(path: String, customerId: String, body: JsonObject): JsonObject {
        val response = httpClient.post("$retrievalServerUrl$path") {
            engineCustomer(customerId)
            contentType(ContentType.Application.Json)
            setBody(json.encodeToString(JsonObject.serializer(), body))
        }
        check(response.status.isSuccess()) { "Coding job delete failed: ${response.status}" }
        return json.parseToJsonElement(response.bodyAsText()) as? JsonObject ?: JsonObject(emptyMap())
    }

    private fun JsonObject.int(key: String): Int = (this[key] as? JsonPrimitive)?.intOrNull ?: 0

    private suspend fun post(path: String, customerId: String, runnerId: String?, body: JsonObject): CodingReply = call {
        val response = httpClient.post("$retrievalServerUrl$path") {
            engineCustomer(customerId)
            engineRunner(runnerId)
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
        /** The most chats or runs one deletion names: retrieval's own limit. */
        const val MAX_IDS_PER_DELETE = 500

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
