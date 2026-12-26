package com.genflowly.providers

import io.ktor.client.plugins.HttpRequestRetryConfig
import io.ktor.client.plugins.api.Send
import io.ktor.client.plugins.api.createClientPlugin
import io.ktor.client.request.HttpRequestBuilder
import io.ktor.client.request.setBody
import io.ktor.http.Url
import io.ktor.http.content.ByteArrayContent
import io.ktor.http.content.OutgoingContent
import io.ktor.http.fullPath
import io.ktor.utils.io.ByteChannel
import io.ktor.utils.io.ByteReadChannel
import io.ktor.utils.io.readRemaining
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.io.readByteArray
import mu.KotlinLogging
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * The proxy's signature on every request it sends the engine (UA-679). The
 * engine verifies it (genai-engine/hosts/cloud/service_auth.py, which states
 * the contract) and acts only for the identity signed here; both sides check
 * genai-engine/tests/fixtures/service_auth_vectors.json.
 *
 * CANONICAL = "v1" LF METHOD LF TARGET LF TIMESTAMP LF NONCE LF X-Customer-Id LF
 * X-Client-App LF X-Runner-Id LF hex(SHA-256(body)) [LF X-Service-Scope],
 * TARGET being the path and query exactly as sent.
 */
object EngineServiceAuth {
    const val TIMESTAMP_HEADER = "X-Service-Timestamp"
    const val NONCE_HEADER = "X-Service-Nonce"
    const val SIGNATURE_HEADER = "X-Service-Signature"
    const val SCOPE_HEADER = "X-Service-Scope"
    const val CUSTOMER_HEADER = "X-Customer-Id"
    const val CLIENT_APP_HEADER = "X-Client-App"
    const val RUNNER_HEADER = "X-Runner-Id"
    const val MIN_KEY_LENGTH = 32
    const val ADMIN_SCOPE = "admin"

    /** On every refusal of the engine's check (401, 403, 413, 503), naming its code. */
    const val REFUSED_HEADER = "X-Service-Auth-Refused"

    /** On GET /health of a proxy that signs its engine calls; the deploy workflows read it. */
    const val SIGNS_HEADER = "X-Engine-Calls-Signed"
    const val SIGNS_VERSION = "v1"

    /** Whether [key] is one the proxy signs with. */
    fun signs(key: String?): Boolean = key != null && key.isNotBlank() && key.length >= MIN_KEY_LENGTH

    fun canonical(
        method: String,
        target: String,
        timestamp: String,
        nonce: String,
        customerId: String,
        clientApp: String,
        runnerId: String,
        bodySha256: String,
        scope: String? = null,
    ): String = (listOf("v1", method.uppercase(), target, timestamp, nonce, customerId, clientApp, runnerId, bodySha256) +
        listOfNotNull(scope)).joinToString("\n")

    fun signature(key: ByteArray, canonical: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return "v1=" + mac.doFinal(canonical.toByteArray(Charsets.UTF_8)).hex()
    }

    fun sha256(body: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(body).hex()

    internal fun ByteArray.hex(): String = joinToString("") { "%02x".format(it) }
}

/**
 * Signs the requests bound for the engine's base URL (same host and port) and
 * leaves every other host alone. Each attempt gets its own time and nonce, so
 * a retry is never a replay.
 */
class EngineRequestSigner(
    key: String,
    engineBaseUrl: String,
    private val clock: () -> Long = { System.currentTimeMillis() / 1000 },
    private val nonces: () -> String = { randomNonce() },
) {
    private val key = key.toByteArray(Charsets.UTF_8)
    private val engine = Url(engineBaseUrl)

    fun appliesTo(url: Url): Boolean = url.host.equals(engine.host, ignoreCase = true) && url.port == engine.port

    suspend fun sign(request: HttpRequestBuilder) {
        val body = bodyBytes(request)
        val timestamp = clock().toString()
        val nonce = nonces()
        val headers = request.headers
        val canonical = EngineServiceAuth.canonical(
            method = request.method.value,
            target = request.url.build().fullPath,
            timestamp = timestamp,
            nonce = nonce,
            customerId = headers[EngineServiceAuth.CUSTOMER_HEADER].orEmpty(),
            clientApp = headers[EngineServiceAuth.CLIENT_APP_HEADER].orEmpty(),
            runnerId = headers[EngineServiceAuth.RUNNER_HEADER].orEmpty(),
            bodySha256 = EngineServiceAuth.sha256(body),
            scope = headers[EngineServiceAuth.SCOPE_HEADER],
        )
        headers[EngineServiceAuth.TIMESTAMP_HEADER] = timestamp
        headers[EngineServiceAuth.NONCE_HEADER] = nonce
        headers[EngineServiceAuth.SIGNATURE_HEADER] = EngineServiceAuth.signature(key, canonical)
    }

    /** The bytes the request sends; a streamed body is read once and sent as those bytes. */
    private suspend fun bodyBytes(request: HttpRequestBuilder): ByteArray = when (val content = request.body) {
        is OutgoingContent.ByteArrayContent -> content.bytes()
        is OutgoingContent.NoContent, is OutgoingContent.ProtocolUpgrade -> ByteArray(0)
        is OutgoingContent.ReadChannelContent -> buffered(request, content, content.readFrom())
        is OutgoingContent.WriteChannelContent -> coroutineScope {
            val channel = ByteChannel()
            launch {
                try {
                    content.writeTo(channel)
                } finally {
                    channel.flushAndClose()
                }
            }
            buffered(request, content, channel)
        }
        else -> ByteArray(0)
    }

    private suspend fun buffered(request: HttpRequestBuilder, content: OutgoingContent, channel: ByteReadChannel): ByteArray {
        val bytes = channel.readRemaining().readByteArray()
        request.setBody(ByteArrayContent(bytes, content.contentType, content.status))
        return bytes
    }

    companion object {
        private val logger = KotlinLogging.logger {}
        private val random = SecureRandom()

        fun randomNonce(): String = ByteArray(16).also(random::nextBytes).joinToString("") { "%02x".format(it) }

        /**
         * The signer for [key]. Without a usable one a production proxy does not
         * start (the engine would refuse every call); any other sends its calls
         * unsigned, for an engine run with ENGINE_SERVICE_AUTH=off.
         */
        fun fromConfig(key: String?, engineBaseUrl: String, production: Boolean): EngineRequestSigner? {
            if (key != null && EngineServiceAuth.signs(key)) return EngineRequestSigner(key, engineBaseUrl)
            val problem = if (key.isNullOrBlank()) {
                "ENGINE_SERVICE_KEY is not set"
            } else {
                "ENGINE_SERVICE_KEY is shorter than ${EngineServiceAuth.MIN_KEY_LENGTH} characters"
            }
            check(!production) { "$problem: a production proxy does not start without it" }
            logger.warn { "$problem: calls to the engine go out unsigned (local development only)" }
            return null
        }
    }
}

class EngineSigningConfig {
    var signer: EngineRequestSigner? = null
}

/**
 * Install after HttpRequestRetry: a plugin installed later sends inside the
 * earlier ones, so this one signs every attempt of the retry loop.
 */
val EngineSigning = createClientPlugin("EngineSigning", ::EngineSigningConfig) {
    val signer = pluginConfig.signer
    on(Send) { request ->
        if (signer != null && signer.appliesTo(request.url.build())) signer.sign(request)
        proceed(request)
    }
}

/** The account a call to the engine acts for; the signature covers it. */
fun HttpRequestBuilder.engineCustomer(customerId: String?) {
    if (!customerId.isNullOrBlank()) headers[EngineServiceAuth.CUSTOMER_HEADER] = customerId
}

/** The Mac runner a call to the engine is made for; the signature covers it. */
fun HttpRequestBuilder.engineRunner(runnerId: String?) {
    if (!runnerId.isNullOrBlank()) headers[EngineServiceAuth.RUNNER_HEADER] = runnerId
}

/**
 * The signed admin scope, which the engine's routes that open platform-wide
 * secrets require; only the system key and model catalog services make those calls.
 */
fun HttpRequestBuilder.engineAdminScope() {
    headers[EngineServiceAuth.SCOPE_HEADER] = EngineServiceAuth.ADMIN_SCOPE
}

/**
 * Retries a 5xx, but not the engine's own refusal (it carries
 * [EngineServiceAuth.REFUSED_HEADER]): a missing or wrong key does not heal on a retry.
 */
fun HttpRequestRetryConfig.retryServerErrorsButEngineRefusals(maxRetries: Int) {
    retryIf(maxRetries) { _, response ->
        response.status.value in 500..599 && response.headers[EngineServiceAuth.REFUSED_HEADER] == null
    }
}
