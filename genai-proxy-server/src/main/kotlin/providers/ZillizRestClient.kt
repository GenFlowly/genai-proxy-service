package com.genflowly.providers

import io.ktor.client.HttpClient
import io.ktor.client.plugins.timeout
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import java.net.URI
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * The admin side's few calls to a Zilliz (Milvus) cluster, over its REST v2
 * API: list the collections (to validate an endpoint and token) and count a
 * collection's rows (before a cluster is retired). Vector traffic never goes
 * through here; the Python services use pymilvus.
 *
 * The endpoint and token are secrets: neither is logged, and nothing a call
 * returns carries them or the cluster's response text, only an [Outcome]
 * and a short reason ("HTTP 401", "code 1800"). [httpClient] must not follow
 * redirects, so the token never goes to another host.
 */
class ZillizRestClient(
    private val httpClient: HttpClient,
    hostSuffixes: List<String>? = null,
    private val timeoutMillis: Long = DEFAULT_TIMEOUT_MILLIS,
) {
    private val allowedSuffixes = (hostSuffixes?.takeIf { it.isNotEmpty() } ?: DEFAULT_HOST_SUFFIXES)
        .map { it.trim().lowercase().removePrefix(".") }
        .filter { it.isNotEmpty() }
    private val json = Json { ignoreUnknownKeys = true }

    enum class Outcome {
        /** The cluster answered and accepted the token. */
        OK,

        /** The cluster (or whatever answers there) refused the token or the call. */
        REJECTED,

        /** Nothing usable came back: unreachable, timed out, 5xx or not JSON. */
        UNAVAILABLE,
    }

    /** One call's result: [value] when [outcome] is OK, else [reason]. */
    data class Result<T>(val outcome: Outcome, val value: T? = null, val reason: String? = null)

    /**
     * [endpoint] normalized ("https://host[:port]", lowercase host, no
     * trailing slash), or null when it is not one this platform connects to:
     * https only, no user info, path, query or fragment, a host name (never
     * an IP address or localhost) under one of the allowed suffixes
     * (PLATFORM_VECTOR_DB_HOST_SUFFIXES, else Zilliz Cloud's domains), port
     * 443 or 19530 when named.
     */
    fun normalizeEndpoint(endpoint: String): String? {
        val raw = endpoint.trim()
        if (raw.isEmpty() || raw.length > MAX_ENDPOINT_LENGTH || raw.any { it.isWhitespace() || it.isISOControl() }) return null
        val uri = runCatching { URI(raw) }.getOrNull() ?: return null
        if (!uri.scheme.equals("https", ignoreCase = true)) return null
        if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
        if (!uri.rawPath.isNullOrEmpty() && uri.rawPath != "/") return null
        val host = uri.host?.lowercase()?.trimEnd('.') ?: return null
        if (host.isEmpty() || host == "localhost" || IP_LITERAL.matches(host) || host.contains(':')) return null
        if (allowedSuffixes.none { host == it || host.endsWith(".$it") }) return null
        val port = uri.port
        if (port != -1 && port !in ALLOWED_PORTS) return null
        return if (port == -1) "https://$host" else "https://$host:$port"
    }

    /** The cluster's collection names: POST /v2/vectordb/collections/list. */
    suspend fun listCollections(endpoint: String, token: String): Result<List<String>> =
        call(endpoint, token, "/v2/vectordb/collections/list", buildJsonObject { }) { data ->
            (data as? JsonArray)?.mapNotNull { it.jsonPrimitive.contentOrNull }
        }

    /** A collection's row count: POST /v2/vectordb/collections/get_stats. */
    suspend fun rowCount(endpoint: String, token: String, collection: String): Result<Long> =
        call(endpoint, token, "/v2/vectordb/collections/get_stats", buildJsonObject { put("collectionName", collection) }) { data ->
            (data as? JsonObject)?.get("rowCount")?.jsonPrimitive?.longOrNull
        }

    private suspend fun <T> call(
        endpoint: String,
        token: String,
        path: String,
        body: JsonObject,
        read: (kotlinx.serialization.json.JsonElement?) -> T?,
    ): Result<T> {
        val base = normalizeEndpoint(endpoint) ?: return Result(Outcome.REJECTED, reason = "endpoint not allowed")
        return try {
            val response = httpClient.post("$base$path") {
                bearerAuth(token)
                contentType(ContentType.Application.Json)
                setBody(body.toString())
                timeout {
                    requestTimeoutMillis = timeoutMillis
                    connectTimeoutMillis = timeoutMillis
                    socketTimeoutMillis = timeoutMillis
                }
            }
            val status = response.status.value
            when {
                status == 401 || status == 403 -> Result(Outcome.REJECTED, reason = "HTTP $status")
                status >= 500 -> Result(Outcome.UNAVAILABLE, reason = "HTTP $status")
                status >= 300 -> Result(Outcome.REJECTED, reason = "HTTP $status")
                else -> {
                    val parsed = runCatching { json.parseToJsonElement(response.bodyAsText()) as? JsonObject }.getOrNull()
                        ?: return Result(Outcome.UNAVAILABLE, reason = "not a cluster response")
                    val code = parsed["code"]?.jsonPrimitive?.intOrNull
                    if (code != 0) return Result(Outcome.REJECTED, reason = "code ${code ?: "missing"}")
                    read(parsed["data"])?.let { Result(Outcome.OK, it) }
                        ?: Result(Outcome.UNAVAILABLE, reason = "not a cluster response")
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // The exception's message can name the endpoint: only its type goes anywhere.
            logger.warn { "Zilliz call $path failed (${e.javaClass.simpleName})" }
            Result(Outcome.UNAVAILABLE, reason = e.javaClass.simpleName)
        }
    }

    companion object {
        /** Zilliz Cloud's cluster domains. */
        val DEFAULT_HOST_SUFFIXES = listOf("zillizcloud.com", "zilliz.com")
        private val ALLOWED_PORTS = setOf(443, 19530)
        private const val MAX_ENDPOINT_LENGTH = 512
        private const val DEFAULT_TIMEOUT_MILLIS = 5_000L
        private val IP_LITERAL = Regex("^[0-9.]+$")
    }
}
