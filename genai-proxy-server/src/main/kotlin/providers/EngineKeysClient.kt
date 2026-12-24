package com.genflowly.providers

import io.ktor.client.HttpClient
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import mu.KLogger

/** A stored key as the engine opens it: the stored value, the EncryptionContext its row was encrypted under, a vector DB's endpoint. */
@Serializable
data class RewrapKey(
    val kind: String,
    val vendor: String,
    val value: String,
    val context: Map<String, String>? = null,
    val endpoint: String? = null,
)

@Serializable
data class WrappedKey(val kind: String, val vendor: String, val blob: JsonObject)

@Serializable
data class RewrapFailure(val kind: String, val vendor: String, val code: String)

@Serializable
data class RewrapResponse(val keys: List<WrappedKey>, val failed: List<RewrapFailure> = emptyList())

@Serializable
private data class RewrapRequest(val deviceId: String, val devicePublicKey: String, val keys: List<RewrapKey>)

/**
 * The engine's re-wrap route (`POST /keys/rewrap`, UA-634): the one service with KMS Decrypt opens an
 * account's stored keys and encrypts each for a Mac's device key. The proxy only carries the stored
 * values there and the blobs back; it can open neither. Null when the engine didn't answer 200.
 */
class EngineKeysClient(
    private val logger: KLogger,
    private val httpClient: HttpClient,
    private val retrievalServerUrl: String,
) {
    private val json = Json { ignoreUnknownKeys = true }

    suspend fun rewrap(customerId: String, deviceId: String, devicePublicKey: String, keys: List<RewrapKey>): RewrapResponse? {
        val response = try {
            httpClient.post("$retrievalServerUrl/keys/rewrap") {
                header("X-Customer-Id", customerId)
                contentType(ContentType.Application.Json)
                setBody(json.encodeToString(RewrapRequest(deviceId, devicePublicKey, keys)))
            }
        } catch (e: Exception) {
            logger.warn { "Engine key re-wrap unreachable (${e.javaClass.simpleName})" }
            return null
        }
        if (!response.status.isSuccess()) {
            logger.warn { "Engine key re-wrap for device $deviceId answered ${response.status}" }
            return null
        }
        return runCatching { json.decodeFromString<RewrapResponse>(response.bodyAsText()) }
            .onFailure { logger.warn { "Engine key re-wrap answered a body that isn't one (${it.javaClass.simpleName})" } }
            .getOrNull()
    }
}
