package com.genflowly.providers

import io.ktor.client.HttpClient
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import mu.KLogger

/** What the engine answered: its status and JSON body as they were, or 503 and an empty body when it couldn't be reached. */
data class EngineReply(val status: Int, val body: String) {
    val ok: Boolean get() = status in 200..299
}

/**
 * The engine's vector routes (`/vectors/upsert`, `/vectors/delete`, `/vectors/reembed`; UA-637): the Mac's vectors into the account's own vector DB,
 * their deletion, and the background re-embed after an embedding key change. The proxy relays bodies as
 * they are, with the account in X-Customer-Id; it never opens a vector DB or embeds anything itself.
 */
class EngineVectorsClient(
    private val logger: KLogger,
    private val httpClient: HttpClient,
    private val retrievalServerUrl: String,
) {
    suspend fun upsert(customerId: String, body: String): EngineReply = post("/vectors/upsert", customerId, body)

    suspend fun delete(customerId: String, body: String): EngineReply = post("/vectors/delete", customerId, body)

    suspend fun reembed(customerId: String, modelId: String): EngineReply =
        post("/vectors/reembed", customerId, Json.encodeToString(buildJsonObject { put("model", modelId) }))

    private suspend fun post(path: String, customerId: String, body: String): EngineReply {
        val response = try {
            httpClient.post("$retrievalServerUrl$path") {
                header("X-Customer-Id", customerId)
                contentType(ContentType.Application.Json)
                setBody(body)
            }
        } catch (e: Exception) {
            logger.warn { "Engine $path unreachable (${e.javaClass.simpleName})" }
            return EngineReply(503, "")
        }
        return EngineReply(response.status.value, response.bodyAsText())
    }
}
