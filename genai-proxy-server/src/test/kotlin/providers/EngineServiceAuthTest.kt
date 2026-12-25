package providers

import com.genflowly.providers.EngineRequestSigner
import com.genflowly.providers.EngineServiceAuth
import com.genflowly.providers.EngineSigning
import com.genflowly.providers.engineAdminScope
import com.genflowly.providers.engineCustomer
import com.genflowly.providers.engineRunner
import com.genflowly.providers.retryServerErrorsButEngineRefusals
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.HttpRequestRetry
import io.ktor.client.request.HttpRequestBuilder
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.parameter
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.request.url
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.OutgoingContent
import io.ktor.http.contentType
import io.ktor.http.headersOf
import io.ktor.http.fullPath
import io.ktor.utils.io.ByteWriteChannel
import io.ktor.utils.io.writeFully
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * UA-679: every call to the engine carries the HMAC the engine verifies
 * (genai-engine/hosts/cloud/service_auth.py). The canonical form is pinned by
 * the vectors file the engine's tests read too, so the two sides can't drift.
 */
class EngineServiceAuthTest {

    private val engineUrl = "http://retrieval-server:5001"
    private val key = "proxy-test-key-" + "0123456789abcdef".repeat(2)
    private val seen = mutableListOf<HttpRequestData>()

    private fun signer(nonces: Iterator<String> = generateSequence(1) { it + 1 }.map { "%032x".format(it) }.iterator()) =
        EngineRequestSigner(key, engineUrl, clock = { 1_767_225_600L }, nonces = { nonces.next() })

    private fun client(statuses: List<HttpStatusCode> = listOf(HttpStatusCode.OK), retry: Boolean = false): HttpClient {
        val replies = statuses.iterator()
        return HttpClient(MockEngine { request ->
            seen += request
            respond("{}", if (replies.hasNext()) replies.next() else HttpStatusCode.OK)
        }) {
            if (retry) install(HttpRequestRetry) {
                retryOnServerErrors(maxRetries = 1)
                constantDelay(millis = 1)
            }
            install(EngineSigning) { signer = signer() }
        }
    }

    private suspend fun bodyOf(request: HttpRequestData): ByteArray = when (val body = request.body) {
        is OutgoingContent.ByteArrayContent -> body.bytes()
        else -> ByteArray(0)
    }

    /** What the engine recomputes from the request as it arrives. */
    private suspend fun expectedSignature(request: HttpRequestData): String = EngineServiceAuth.signature(
        key.toByteArray(),
        EngineServiceAuth.canonical(
            request.method.value, request.url.fullPath,
            request.headers[EngineServiceAuth.TIMESTAMP_HEADER]!!, request.headers[EngineServiceAuth.NONCE_HEADER]!!,
            request.headers[EngineServiceAuth.CUSTOMER_HEADER].orEmpty(), request.headers[EngineServiceAuth.CLIENT_APP_HEADER].orEmpty(),
            request.headers[EngineServiceAuth.RUNNER_HEADER].orEmpty(), EngineServiceAuth.sha256(bodyOf(request)),
            request.headers[EngineServiceAuth.SCOPE_HEADER],
        ),
    )

    @Test
    fun `every shared vector signs to its signature`() {
        val doc = Json.parseToJsonElement(File("../genai-engine/tests/fixtures/service_auth_vectors.json").readText()).jsonObject
        val vectorKey = doc.getValue("key").jsonPrimitive.content.toByteArray()
        val vectors = doc.getValue("vectors").jsonArray
        assertTrue(vectors.size >= 5)
        for (element in vectors) {
            val v = element.jsonObject
            fun field(name: String) = v.getValue(name).jsonPrimitive.content
            val digest = EngineServiceAuth.sha256(field("body").toByteArray(Charsets.UTF_8))
            assertEquals(field("body_sha256"), digest, field("name"))
            val canonical = EngineServiceAuth.canonical(
                field("method"), field("target"), field("timestamp"), field("nonce"), field("customer_id"),
                field("client_app"), field("runner_id"), digest, v["scope"]?.jsonPrimitive?.content,
            )
            assertEquals(field("canonical"), canonical, field("name"))
            assertEquals(field("signature"), EngineServiceAuth.signature(vectorKey, canonical), field("name"))
        }
    }

    @Test
    fun `a call to the engine is signed over its method, path and query, identity and body`() = runBlocking {
        client().post("$engineUrl/search") {
            parameter("q", "a b|c")
            engineCustomer("CU-1")
            header(EngineServiceAuth.CLIENT_APP_HEADER, "REACT_APP")
            engineRunner("runner-1")
            contentType(ContentType.Application.Json)
            setBody("""{"customer_id":"CU-1","query":"café"}""")
        }
        val request = seen.single()
        assertEquals("/search?q=a+b%7Cc", request.url.fullPath)
        assertEquals("1767225600", request.headers[EngineServiceAuth.TIMESTAMP_HEADER])
        assertEquals("%032x".format(1), request.headers[EngineServiceAuth.NONCE_HEADER])
        assertEquals(expectedSignature(request), request.headers[EngineServiceAuth.SIGNATURE_HEADER])
        assertTrue(request.headers[EngineServiceAuth.SIGNATURE_HEADER]!!.matches(Regex("v1=[0-9a-f]{64}")))
    }

    @Test
    fun `a call without identity or body signs empty lines and the empty body's digest`() = runBlocking {
        client().get("$engineUrl/providers")
        val request = seen.single()
        assertEquals(expectedSignature(request), request.headers[EngineServiceAuth.SIGNATURE_HEADER])
        assertNull(request.headers[EngineServiceAuth.CUSTOMER_HEADER])
    }

    @Test
    fun `only the engine's host and port are signed`() = runBlocking {
        val http = client()
        http.post("https://encoding.example.com/encode") { setBody("{}") }
        http.get("http://retrieval-server:5002/providers")
        http.get("http://auth.example.com/.well-known/jwks.json")
        assertEquals(3, seen.size)
        seen.forEach { request ->
            assertNull(request.headers[EngineServiceAuth.SIGNATURE_HEADER], request.url.toString())
            assertNull(request.headers[EngineServiceAuth.NONCE_HEADER], request.url.toString())
        }
    }

    @Test
    fun `each retry is signed again with its own nonce`() = runBlocking {
        client(listOf(HttpStatusCode.ServiceUnavailable, HttpStatusCode.OK), retry = true).post("$engineUrl/runs") {
            engineCustomer("CU-1")
            setBody("""{"customer_id":"CU-1"}""")
        }
        assertEquals(2, seen.size)
        assertNotEquals(seen[0].headers[EngineServiceAuth.NONCE_HEADER], seen[1].headers[EngineServiceAuth.NONCE_HEADER])
        seen.forEach { assertEquals(expectedSignature(it), it.headers[EngineServiceAuth.SIGNATURE_HEADER]) }
    }

    @Test
    fun `a streamed body is signed over the bytes actually sent`() = runBlocking {
        val payload = """{"customer_id":"CU-1","rows":[1,2,3]}""".toByteArray()
        client().post("$engineUrl/vectors/upsert") {
            engineCustomer("CU-1")
            setBody(object : OutgoingContent.WriteChannelContent() {
                override val contentType = ContentType.Application.Json
                override suspend fun writeTo(channel: ByteWriteChannel) {
                    channel.writeFully(payload, 0, 10)
                    channel.writeFully(payload, 10, payload.size)
                }
            })
        }
        val request = seen.single()
        assertEquals(payload.decodeToString(), bodyOf(request).decodeToString())
        assertEquals(expectedSignature(request), request.headers[EngineServiceAuth.SIGNATURE_HEADER])
    }

    @Test
    fun `a WebSocket handshake to the engine is signed with the empty body's digest`() = runBlocking {
        val request = HttpRequestBuilder().apply {
            url("ws://retrieval-server:5001/voice")
            engineCustomer("CU-1")
            // The handshake's body (ClientUpgradeContent) is a NoContent.
            setBody(object : OutgoingContent.NoContent() {})
        }
        val signer = signer()
        assertTrue(signer.appliesTo(request.url.build()))
        signer.sign(request)
        val expected = EngineServiceAuth.signature(
            key.toByteArray(),
            EngineServiceAuth.canonical("GET", "/voice", "1767225600", "%032x".format(1), "CU-1", "", "", EngineServiceAuth.sha256(ByteArray(0))),
        )
        assertEquals(expected, request.headers[EngineServiceAuth.SIGNATURE_HEADER])
    }

    @Test
    fun `outside production no key, or one that is too short, signs nothing`() {
        assertNull(EngineRequestSigner.fromConfig(null, engineUrl, production = false))
        assertNull(EngineRequestSigner.fromConfig("short", engineUrl, production = false))
        assertTrue(EngineRequestSigner.fromConfig(key, engineUrl, production = true) != null)
        assertTrue(EngineServiceAuth.signs(key))
        assertFalse(EngineServiceAuth.signs("short"))
        assertFalse(EngineServiceAuth.signs(null))
    }

    @Test
    fun `a production proxy without a usable key refuses to start`() {
        assertFailsWith<IllegalStateException> { EngineRequestSigner.fromConfig(null, engineUrl, production = true) }
        assertFailsWith<IllegalStateException> { EngineRequestSigner.fromConfig("short", engineUrl, production = true) }
    }

    private fun retryingClient(vararg replies: Pair<HttpStatusCode, String?>): HttpClient {
        val queue = replies.iterator()
        return HttpClient(MockEngine { request ->
            seen += request
            val (status, refused) = if (queue.hasNext()) queue.next() else (HttpStatusCode.OK to null)
            respond("{}", status, if (refused == null) headersOf() else headersOf(EngineServiceAuth.REFUSED_HEADER, refused))
        }) {
            install(HttpRequestRetry) {
                retryServerErrorsButEngineRefusals(maxRetries = 3)
                constantDelay(millis = 1)
            }
        }
    }

    @Test
    fun `an engine refusal is not retried and an engine failure is`() = runBlocking {
        retryingClient(HttpStatusCode.ServiceUnavailable to "SERVICE_AUTH_NOT_CONFIGURED").get("$engineUrl/providers")
        assertEquals(1, seen.size)
        seen.clear()
        retryingClient(HttpStatusCode.ServiceUnavailable to null, HttpStatusCode.OK to null).get("$engineUrl/providers")
        assertEquals(2, seen.size)
    }

    @Test
    fun `the platform-secret calls carry the admin scope it signs`() = runBlocking {
        client().post("$engineUrl/vector-db/clusters/check") {
            engineAdminScope()
            setBody("{}")
        }
        val request = seen.single()
        assertEquals("admin", request.headers[EngineServiceAuth.SCOPE_HEADER])
        assertEquals(expectedSignature(request), request.headers[EngineServiceAuth.SIGNATURE_HEADER])
    }

    @Test
    fun `a nonce is 16 random bytes in hex`() {
        val a = EngineRequestSigner.randomNonce()
        assertTrue(a.matches(Regex("[0-9a-f]{32}")))
        assertNotEquals(a, EngineRequestSigner.randomNonce())
    }

    @Test
    fun `the configured key never prints`() {
        val config = com.genflowly.config.SecretValue(key)
        assertEquals("SecretValue(***)", config.toString())
        assertTrue(key !in config.toString())
    }

    @Test
    fun `a blank customer or runner adds no header`() {
        val request = HttpRequestBuilder().apply {
            engineCustomer("")
            engineRunner(null)
        }
        assertNull(request.headers[EngineServiceAuth.CUSTOMER_HEADER])
        assertNull(request.headers[EngineServiceAuth.RUNNER_HEADER])
    }
}
