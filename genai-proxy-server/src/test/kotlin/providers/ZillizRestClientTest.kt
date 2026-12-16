package com.genflowly.providers

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.respondError
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What the admin side sends a Zilliz cluster, which endpoints it agrees to call, and what it makes of the answers. */
class ZillizRestClientTest {

    private val requests = mutableListOf<HttpRequestData>()

    private fun client(handler: suspend io.ktor.client.engine.mock.MockRequestHandleScope.(HttpRequestData) -> io.ktor.client.request.HttpResponseData) =
        ZillizRestClient(
            HttpClient(MockEngine { request -> requests += request; handler(request) }) { followRedirects = false },
        )

    private val json = headersOf(HttpHeaders.ContentType, "application/json")

    @Test
    fun `only https Zilliz hosts are endpoints`() {
        val zilliz = client { respond("{}") }
        assertEquals(
            "https://in03-abc.serverless.gcp-us-west1.cloud.zilliz.com",
            zilliz.normalizeEndpoint(" https://IN03-abc.serverless.gcp-us-west1.cloud.zilliz.com/ "),
        )
        assertEquals(
            "https://in01-abc.aws-us-west-2.vectordb.zillizcloud.com:19530",
            zilliz.normalizeEndpoint("https://in01-abc.aws-us-west-2.vectordb.zillizcloud.com:19530"),
        )
        listOf(
            "http://in03-abc.cloud.zilliz.com",
            "https://localhost",
            "https://127.0.0.1",
            "https://[::1]",
            "https://169.254.169.254",
            "https://in03-abc.cloud.zilliz.com.evil.example",
            "https://evilzilliz.com",
            "https://user:pw@in03-abc.cloud.zilliz.com",
            "https://in03-abc.cloud.zilliz.com/v2/vectordb",
            "https://in03-abc.cloud.zilliz.com?x=1",
            "https://in03-abc.cloud.zilliz.com:8080",
            "in03-abc.cloud.zilliz.com",
            "",
        ).forEach { assertNull(zilliz.normalizeEndpoint(it), it) }
    }

    @Test
    fun `configured host suffixes replace Zilliz Cloud's`() {
        val custom = ZillizRestClient(HttpClient(MockEngine { respond("{}") }), hostSuffixes = listOf("milvus.example.org"))
        assertEquals("https://db.milvus.example.org", custom.normalizeEndpoint("https://db.milvus.example.org"))
        assertNull(custom.normalizeEndpoint("https://in03-abc.cloud.zilliz.com"))
    }

    @Test
    fun `collections are listed with the token as a bearer token`() = runTest {
        val zilliz = client { respond("""{"code":0,"data":["notes_voyage_4_large","memory_m"]}""", HttpStatusCode.OK, json) }
        val result = zilliz.listCollections("https://in03-abc.cloud.zilliz.com", "token-1234")

        assertEquals(ZillizRestClient.Outcome.OK, result.outcome)
        assertEquals(listOf("notes_voyage_4_large", "memory_m"), result.value)
        val request = requests.single()
        assertEquals("https://in03-abc.cloud.zilliz.com/v2/vectordb/collections/list", request.url.toString())
        assertEquals("Bearer token-1234", request.headers[HttpHeaders.Authorization])
    }

    @Test
    fun `a collection's row count comes from its stats`() = runTest {
        val zilliz = client { respond("""{"code":0,"data":{"rowCount":42}}""", HttpStatusCode.OK, json) }
        val result = zilliz.rowCount("https://in03-abc.cloud.zilliz.com", "t", "notes_m")

        assertEquals(42L, result.value)
        assertEquals("""{"collectionName":"notes_m"}""", (requests.single().body as TextContent).text)
    }

    @Test
    fun `refusals and outages are told apart and never carry the response text`() = runTest {
        val cases = listOf(
            client { respondError(HttpStatusCode.Unauthorized, "token token-1234 is wrong") } to ZillizRestClient.Outcome.REJECTED,
            client { respond("""{"code":1800,"message":"user hasn't authenticated token-1234"}""", HttpStatusCode.OK, json) } to
                ZillizRestClient.Outcome.REJECTED,
            client { respond("", HttpStatusCode.Found, headersOf(HttpHeaders.Location, "https://elsewhere.example/")) } to
                ZillizRestClient.Outcome.REJECTED,
            client { respondError(HttpStatusCode.ServiceUnavailable) } to ZillizRestClient.Outcome.UNAVAILABLE,
            client { respond("<html>token-1234</html>", HttpStatusCode.OK) } to ZillizRestClient.Outcome.UNAVAILABLE,
            client { throw java.net.ConnectException("connect to https://in03-abc.cloud.zilliz.com failed") } to
                ZillizRestClient.Outcome.UNAVAILABLE,
        )
        cases.forEach { (zilliz, expected) ->
            val result = zilliz.listCollections("https://in03-abc.cloud.zilliz.com", "token-1234")
            assertEquals(expected, result.outcome, result.reason)
            assertFalse("token-1234" in result.toString(), result.toString())
            assertFalse("zilliz.com" in result.toString(), result.toString())
        }
        assertTrue(requests.none { it.url.host == "elsewhere.example" })
    }

    @Test
    fun `an endpoint that isn't allowed is never called`() = runTest {
        val zilliz = client { respond("""{"code":0,"data":[]}""", HttpStatusCode.OK, json) }
        val result = zilliz.listCollections("https://169.254.169.254", "t")
        assertEquals(ZillizRestClient.Outcome.REJECTED, result.outcome)
        assertTrue(requests.isEmpty())
    }
}
