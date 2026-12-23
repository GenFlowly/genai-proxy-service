package com.genflowly.providers

import com.auth0.jwt.JWT
import com.auth0.jwt.exceptions.JWTDecodeException
import io.ktor.client.HttpClient
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import com.genflowly.EmbeddingConstants
import com.genflowly.observability.Metrics
import com.genflowly.models.encoding.EncodingCreateCollectionsRequest
import com.genflowly.models.encoding.EncodingSaveConversationRequest
import com.genflowly.models.encoding.EncodingSaveInstructionRequest
import com.genflowly.models.encoding.EncodingSaveMemoryRequest
import com.genflowly.models.encoding.EncodingSaveNoteRequest
import com.genflowly.models.encoding.EncodingSavePartRequest
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import mu.KLogger

/**
 * The single HTTP client for the encoding-server (embedding pipeline). No
 * business logic — callers own scheduling (fire-and-forget vs awaited) and
 * any batching decisions.
 *
 * Failures are logged, never thrown — except cancellation, which is rethrown
 * so a shutdown (AppScope.shutdown) or a cancelled request stops the call
 * instead of being logged as an encoding error.
 */
class EncodingServerClient(
    private val httpClient: HttpClient,
    private val logger: KLogger,
    private val configuredUrl: String?
) {

    /**
     * Ensures the customer's vector collections exist. Skips (with a warning)
     * when no encoding server is configured — collection creation is a
     * best-effort onboarding enhancement.
     */
    suspend fun ensureCollections(customerId: String, authHeader: String, modelName: String? = null) {
        val baseUrl = configuredUrl
        if (baseUrl == null) {
            Metrics.count("internal_client_total", 1.0, "operation" to "/create-collections", "status" to "not_configured")
            logger.warn { "ENCODING_SERVER_URL is not set. Skipping collection check/creation." }
            return
        }
        if (!forwardable(authHeader, "/create-collections")) return
        try {
            logger.info { "Ensuring collections exist for customerId=$customerId on encoding server $baseUrl" }
            val createRes = httpClient.post("$baseUrl/create-collections") {
                header(HttpHeaders.Authorization, authHeader)
                contentType(ContentType.Application.Json)
                setBody(
                    EncodingCreateCollectionsRequest(
                        modelType = EmbeddingConstants.modelTypeFor(modelName),
                        modelName = modelName ?: EmbeddingConstants.MODEL_NAME
                    )
                )
            }
            val createBody = createRes.bodyAsText()

            if (!createRes.status.isSuccess()) {
                logger.error { "Collection creation/check failed with status ${createRes.status}. Body: $createBody" }
            } else {
                logger.info { "Collections successfully verified/created for customerId=$customerId" }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Failed to ensure collection creation for customer $customerId" }
        }
    }

    /**
     * Pushes a note into the realtime embedding pipeline (/encode-notes).
     * Transport failures are logged, not thrown — encoding is best-effort.
     */
    suspend fun encodeNote(request: EncodingSaveNoteRequest, bearerToken: String) {
        val baseUrl = configuredUrl
        if (baseUrl == null) {
            Metrics.count("internal_client_total", 1.0, "operation" to "/encode-notes", "status" to "not_configured")
            logger.warn { "ENCODING_SERVER_URL is not set. Skipping note encoding for note ${request.data.noteKey}." }
            return
        }
        if (!forwardable(bearerToken, "/encode-notes")) return
        val url = "$baseUrl/encode-notes"
        try {
            logger.info { "Sending note to encoding server: $url" }
            val response = httpClient.post(url) {
                contentType(ContentType.Application.Json)
                header(HttpHeaders.Authorization, "Bearer $bearerToken")
                setBody(request)
            }
            if (response.status.isSuccess()) {
                logger.info { "Successfully sent note to encoding server" }
            } else {
                val errorBody = response.bodyAsText()
                logger.error { "Failed to send note to encoding server: ${response.status} $errorBody" }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Error sending note to encoding server" }
        }
    }

    /**
     * Pushes a memory into the realtime embedding pipeline (/encode-memories).
     * Transport failures are logged, not thrown — memory embedding is
     * best-effort; the DDB row remains the source of truth.
     */
    suspend fun encodeMemory(request: EncodingSaveMemoryRequest, bearerToken: String) {
        val baseUrl = configuredUrl
        if (baseUrl == null) {
            Metrics.count("internal_client_total", 1.0, "operation" to "/encode-memories", "status" to "not_configured")
            logger.warn { "ENCODING_SERVER_URL is not set. Skipping memory encoding for ${request.data.memoryKey}." }
            return
        }
        if (!forwardable(bearerToken, "/encode-memories")) return
        val url = "$baseUrl/encode-memories"
        try {
            val response = httpClient.post(url) {
                contentType(ContentType.Application.Json)
                header(HttpHeaders.Authorization, "Bearer $bearerToken")
                setBody(request)
            }
            if (response.status.isSuccess()) {
                logger.info { "Successfully sent memory ${request.data.memoryKey} to encoding server" }
            } else {
                val errorBody = response.bodyAsText()
                logger.error { "Failed to send memory to encoding server: ${response.status} $errorBody" }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Error sending memory to encoding server" }
        }
    }

    /**
     * Pushes an instruction version into the realtime embedding pipeline
     * (/encode-instructions). Transport failures are logged, not thrown —
     * indexing is best-effort; the Instructions table is the source of truth.
     */
    suspend fun encodeInstruction(request: EncodingSaveInstructionRequest, bearerToken: String) {
        val baseUrl = configuredUrl
        if (baseUrl == null) {
            Metrics.count("internal_client_total", 1.0, "operation" to "/encode-instructions", "status" to "not_configured")
            logger.warn { "ENCODING_SERVER_URL is not set. Skipping instruction encoding for ${request.data.instructionId}." }
            return
        }
        if (!forwardable(bearerToken, "/encode-instructions")) return
        val url = "$baseUrl/encode-instructions"
        try {
            val response = httpClient.post(url) {
                contentType(ContentType.Application.Json)
                header(HttpHeaders.Authorization, "Bearer $bearerToken")
                setBody(request)
            }
            if (response.status.isSuccess()) {
                logger.info { "Successfully sent instruction ${request.data.instructionId} v${request.data.version} to encoding server" }
            } else {
                val errorBody = response.bodyAsText()
                logger.error { "Failed to send instruction to encoding server: ${response.status} $errorBody" }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Error sending instruction to encoding server" }
        }
    }

    /**
     * Pushes a part version into the realtime embedding pipeline
     * (/encode-parts). Transport failures are logged, not thrown — indexing
     * is best-effort; the Parts table is the source of truth.
     */
    suspend fun encodePart(request: EncodingSavePartRequest, bearerToken: String) {
        val baseUrl = configuredUrl
        if (baseUrl == null) {
            Metrics.count("internal_client_total", 1.0, "operation" to "/encode-parts", "status" to "not_configured")
            logger.warn { "ENCODING_SERVER_URL is not set. Skipping part encoding for ${request.data.partId}." }
            return
        }
        if (!forwardable(bearerToken, "/encode-parts")) return
        try {
            val response = httpClient.post("$baseUrl/encode-parts") {
                contentType(ContentType.Application.Json)
                header(HttpHeaders.Authorization, "Bearer $bearerToken")
                setBody(request)
            }
            if (response.status.isSuccess()) {
                logger.info { "Successfully sent part ${request.data.partId} v${request.data.version} to encoding server" }
            } else {
                val errorBody = response.bodyAsText()
                logger.error { "Failed to send part to encoding server: ${response.status} $errorBody" }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Error sending part to encoding server" }
        }
    }

    /**
     * Pushes a completed conversation exchange into the realtime embedding
     * pipeline (/encode-conversations). Returns the status the encoding API
     * answered with, or null when it wasn't called or never answered.
     * Transport failures are logged, not thrown — indexing is best-effort;
     * the Message table is the source of truth.
     *
     * A 4xx means the API turned the exchange away before the pipeline
     * started; the caller re-embeds it another way, so it is a warning.
     */
    suspend fun encodeConversation(request: EncodingSaveConversationRequest, bearerToken: String): Int? {
        val baseUrl = configuredUrl
        if (baseUrl == null) {
            Metrics.count("internal_client_total", 1.0, "operation" to "/encode-conversations", "status" to "not_configured")
            logger.warn { "ENCODING_SERVER_URL is not set. Skipping conversation encoding for ${request.data.messageKey}." }
            return null
        }
        if (!forwardable(bearerToken, "/encode-conversations")) return null
        val url = "$baseUrl/encode-conversations"
        try {
            val response = httpClient.post(url) {
                contentType(ContentType.Application.Json)
                header(HttpHeaders.Authorization, "Bearer $bearerToken")
                setBody(request)
            }
            val status = response.status
            if (status.isSuccess()) {
                logger.info { "Successfully sent conversation exchange ${request.data.messageKey} to encoding server" }
            } else if (status.value in 400..499) {
                val errorBody = response.bodyAsText()
                logger.warn {
                    "Encoding server turned away conversation exchange ${request.data.messageKey}: $status $errorBody " +
                        "(bearer token ${describeTokenLifetime(bearerToken)})"
                }
            } else {
                val errorBody = response.bodyAsText()
                logger.error { "Failed to send conversation exchange to encoding server: $status $errorBody" }
            }
            return status.value
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Error sending conversation exchange to encoding server" }
            return null
        }
    }

    /**
     * True when [bearerToken] may go to the encoding API: a signed-in user's
     * token (a JWT), which its JWT authorizer checks. Anything else, such as
     * a developer's `gfy_` key, never leaves the proxy (UA-511): the
     * authorizer refuses it anyway, and sending it hands a long-lived key to
     * a second service and its logs. The call is skipped and counted.
     */
    private fun forwardable(bearerToken: String, operation: String): Boolean {
        if (isUserToken(bearerToken)) return true
        Metrics.count("internal_client_total", 1.0, "operation" to operation, "status" to "not_a_user_token")
        logger.info { "Not calling the encoding API $operation: the request didn't come with a user's token" }
        return false
    }

    /**
     * The token's app and remaining lifetime, from its unverified claims, so a
     * rejection's log line shows whether the token had expired. Never the
     * token itself.
     */
    private fun describeTokenLifetime(bearerToken: String): String = try {
        val jwt = JWT.decode(bearerToken)
        val app = jwt.getClaim("azp").asString() ?: "unknown app"
        val expiresAt = jwt.expiresAt?.toInstant()
        if (expiresAt == null) {
            "from $app has no exp claim"
        } else {
            val seconds = Duration.between(Instant.now(), expiresAt).seconds
            if (seconds >= 0) "from $app expires in ${seconds}s" else "from $app expired ${-seconds}s ago"
        }
    } catch (e: JWTDecodeException) {
        "is not a JWT"
    }

    companion object {
        /** Whether [token] is a user's JWT, the only bearer the encoding API is sent; never a developer key (UA-511). */
        fun isUserToken(token: String?): Boolean =
            token != null && runCatching { JWT.decode(token.removePrefix("Bearer ").trim()) }.isSuccess
    }
}
