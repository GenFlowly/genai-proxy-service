package com.genflowly.config

import com.genflowly.messages.respondInternalError
import io.ktor.client.request.get
import io.ktor.client.request.options
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.OutgoingContent
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.request.receive
import io.ktor.server.request.receiveText
import io.ktor.server.response.respondText
import io.ktor.server.response.respondTextWriter
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.ktor.utils.io.ByteWriteChannel
import io.ktor.utils.io.writeFully
import kotlinx.coroutines.async
import kotlinx.serialization.Serializable
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** F-27 (UA-706): every route reads at most its body limit, and every client IP has a request budget. */
class RequestLimitsTest {
    @Serializable
    private data class Note(val text: String)

    private val web = "https://genflowly.com"

    private fun ApplicationTestBuilder.app(limiter: ClientRateLimiter? = null) {
        install(ContentNegotiation) { json() }
        application {
            configureRequestErrors()
            configureCors(allowedOrigins = setOf(web))
            configureRequestBodyLimits(1024, mapOf("/sync" to 4096))
            if (limiter != null) configureRateLimits(3, limiter)
        }
        routing {
            post("/notes") { call.respondText(call.receive<Note>().text.length.toString()) }
            post("/sync") { call.respondText(call.receiveText().length.toString()) }
            post("/guarded") {
                try {
                    call.respondText(call.receive<Note>().text)
                } catch (e: Exception) {
                    call.respondInternalError(e)
                }
            }
            get("/api/v1/models") { call.respondText("ok") }
            get("/health") { call.respondText("up") }
        }
    }

    private fun note(size: Int) = """{"text":"${"x".repeat(size)}"}"""

    private suspend fun HttpResponse.assertTooLarge() {
        assertEquals(HttpStatusCode.PayloadTooLarge, status)
        val body = bodyAsText()
        assertTrue("\"code\":\"REQUEST_TOO_LARGE\"" in body, body)
        assertTrue("xxxx" !in body, body)
    }

    @Test
    fun `a body declared over the limit is refused with 413 before the route reads it`() = testApplication {
        app()
        client.post("/notes") { contentType(ContentType.Application.Json); setBody(note(2048)) }.assertTooLarge()
        client.post("/guarded") { contentType(ContentType.Application.Json); setBody(note(2048)) }.assertTooLarge()
        assertEquals("100", client.post("/notes") { contentType(ContentType.Application.Json); setBody(note(100)) }.bodyAsText())
    }

    @Test
    fun `a streamed body without a length is cut off at the limit`() = testApplication {
        app()
        val streamed = object : OutgoingContent.WriteChannelContent() {
            override val contentType = ContentType.Application.Json
            override suspend fun writeTo(channel: ByteWriteChannel) {
                channel.writeFully(note(64 * 1024).toByteArray())
            }
        }
        client.post("/notes") { setBody(streamed) }.assertTooLarge()
        client.post("/guarded") { setBody(streamed) }.assertTooLarge()
    }

    @Test
    fun `a route with its own limit takes a larger body`() = testApplication {
        app()
        assertEquals("3000", client.post("/sync") { setBody("y".repeat(3000)) }.bodyAsText())
        client.post("/sync") { setBody("y".repeat(5000)) }.assertTooLarge()
    }

    @Test
    fun `a client over its budget gets 429 with Retry-After, others and the probes go on`() = testApplication {
        var now = 0L
        app(ClientRateLimiter(3, nanoTime = { now }))
        repeat(3) { assertEquals(HttpStatusCode.OK, client.get("/api/v1/models") { header("Fly-Client-IP", "203.0.113.7") }.status) }

        val refused = client.get("/api/v1/models") {
            header("Fly-Client-IP", "203.0.113.7")
            header(HttpHeaders.Origin, web)
        }
        assertEquals(HttpStatusCode.TooManyRequests, refused.status)
        assertEquals("20", refused.headers[HttpHeaders.RetryAfter])
        assertTrue("\"code\":\"RATE_LIMITED\"" in refused.bodyAsText())
        assertEquals(web, refused.headers[HttpHeaders.AccessControlAllowOrigin], "the page can read the 429")

        assertEquals(HttpStatusCode.OK, client.get("/api/v1/models") { header("Fly-Client-IP", "198.51.100.2") }.status)
        assertEquals(HttpStatusCode.OK, client.get("/health") { header("Fly-Client-IP", "203.0.113.7") }.status)

        now += 20_000_000_000L
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/models") { header("Fly-Client-IP", "203.0.113.7") }.status)
        assertEquals(HttpStatusCode.TooManyRequests, client.get("/api/v1/models") { header("Fly-Client-IP", "203.0.113.7") }.status)
    }

    @Test
    fun `a bucket larger than a minute's refill takes what a request costs`() {
        var now = 0L
        val limiter = ClientRateLimiter(perMinute = 10, nanoTime = { now }, burst = 100.0)
        assertNull(limiter.tryAcquire("a", 60.0))
        assertNull(limiter.tryAcquire("a", 40.0))
        assertEquals(120L, limiter.tryAcquire("a", 20.0))
        assertNull(limiter.tryAcquire("b", 1_000.0), "one that costs more than a full bucket takes a full one")
        now += 120_000_000_000
        assertNull(limiter.tryAcquire("a", 20.0))
    }

    @Test
    fun `a full limiter drops its least recently used client, never resets the others (UA-706)`() {
        var now = 0L
        val limiter = ClientRateLimiter(1, maxClients = 10, nanoTime = { now })
        (0 until 10).forEach { i ->
            now += 1_000_000L
            assertNull(limiter.tryAcquire("c$i"))
        }
        now += 1_000_000L
        assertNull(limiter.tryAcquire("newcomer"))
        assertEquals(10, limiter.size)
        assertTrue(limiter.tryAcquire("c9") != null, "an exhausted client got a fresh budget")
        assertTrue(limiter.tryAcquire("c1") != null, "an exhausted client got a fresh budget")
        assertNull(limiter.tryAcquire("c0"), "the least recently used client starts over")
    }

    @Test
    fun `the limiter forgets idle clients first when it is full`() {
        var now = 0L
        val limiter = ClientRateLimiter(2, maxClients = 2, nanoTime = { now })
        assertNull(limiter.tryAcquire("a"))
        assertNull(limiter.tryAcquire("a"))
        assertEquals(30L, limiter.tryAcquire("a"))
        now += 120_000_000_000L
        assertNull(limiter.tryAcquire("b"))
        assertNull(limiter.tryAcquire("c"))
        assertNull(limiter.tryAcquire("a"))
    }

    @Test
    fun `preflights never spend the budget`() = testApplication {
        var now = 0L
        app(ClientRateLimiter(3, nanoTime = { now }))
        repeat(5) {
            val preflight = client.options("/api/v1/models") {
                header("Fly-Client-IP", "203.0.113.8")
                header(HttpHeaders.Origin, web)
                header(HttpHeaders.AccessControlRequestMethod, "GET")
            }
            assertEquals(HttpStatusCode.OK, preflight.status)
        }
        repeat(3) { assertEquals(HttpStatusCode.OK, client.get("/api/v1/models") { header("Fly-Client-IP", "203.0.113.8") }.status) }
        assertEquals(HttpStatusCode.TooManyRequests, client.get("/api/v1/models") { header("Fly-Client-IP", "203.0.113.8") }.status)
    }

    @Test
    fun `an IPv6 client is one bucket per 64-bit prefix`() = testApplication {
        var now = 0L
        app(ClientRateLimiter(2, nanoTime = { now }))
        suspend fun from(address: String) = client.get("/api/v1/models") { header("Fly-Client-IP", address) }.status
        assertEquals(HttpStatusCode.OK, from("2001:db8:1:2::1"))
        assertEquals(HttpStatusCode.OK, from("2001:db8:1:2:ffff:ffff:ffff:fffe"))
        assertEquals(HttpStatusCode.TooManyRequests, from("2001:0db8:0001:0002:abcd::9"))
        assertEquals(HttpStatusCode.OK, from("2001:db8:1:3::1"))
    }

    @Test
    fun `addresses are keyed without a name lookup`() {
        assertEquals("2001:db8:1:2::/64", rateLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"))
        assertEquals("2001:db8:1:2::/64", rateLimitKey("[2001:db8:1:2::7]"))
        assertEquals("fe80:0:0:0::/64", rateLimitKey("fe80::1%eth0"))
        assertEquals("203.0.113.9", rateLimitKey("203.0.113.9"))
        assertEquals("192.0.2.1", rateLimitKey("::ffff:192.0.2.1"))
        assertEquals("example.com", rateLimitKey("example.com"))
        assertEquals("not:an:address:zz", rateLimitKey("not:an:address:zz"))
    }

    @Test
    fun `bodies in flight past the budget are 503 with Retry-After, and the budget comes back`() = testApplication {
        val budget = RequestBodyBudget(1500, perClient = 1500)
        val entered = kotlinx.coroutines.CompletableDeferred<Unit>()
        val release = kotlinx.coroutines.CompletableDeferred<Unit>()
        install(ContentNegotiation) { json() }
        application {
            configureRequestErrors()
            configureRequestBodyLimits(1024, budget = budget)
        }
        routing {
            post("/slow") {
                val text = call.receiveText()
                entered.complete(Unit)
                release.await()
                call.respondText(text.length.toString())
            }
            post("/fast") { call.respondText(call.receiveText().length.toString()) }
        }
        val first = kotlinx.coroutines.coroutineScope {
            val slow = async { client.post("/slow") { setBody("a".repeat(1000)) } }
            entered.await()
            assertEquals(1000L, budget.inUse)
            val busy = client.post("/fast") { setBody("b".repeat(1000)) }
            assertEquals(HttpStatusCode.ServiceUnavailable, busy.status)
            assertEquals("1", busy.headers[HttpHeaders.RetryAfter])
            assertTrue("\"code\":\"SERVER_BUSY\"" in busy.bodyAsText())
            assertEquals("300", client.post("/fast") { setBody("c".repeat(300)) }.bodyAsText())
            release.complete(Unit)
            slow.await()
        }
        assertEquals("1000", first.bodyAsText())
        assertEquals(0L, budget.inUse)
        assertEquals("1000", client.post("/fast") { setBody("d".repeat(1000)) }.bodyAsText())
    }

    @Test
    fun `a streamed reply gives its body's share back when it starts, so long streams don't hold the budget`() = testApplication {
        val budget = RequestBodyBudget(1500, perClient = 1500)
        val streaming = kotlinx.coroutines.CompletableDeferred<Unit>()
        val release = kotlinx.coroutines.CompletableDeferred<Unit>()
        install(ContentNegotiation) { json() }
        application {
            configureRequestErrors()
            configureRequestBodyLimits(1024, budget = budget)
        }
        routing {
            post("/stream") {
                val text = call.receiveText()
                call.respondTextWriter {
                    write(text.length.toString())
                    flush()
                    streaming.complete(Unit)
                    release.await()
                }
            }
            post("/fast") { call.respondText(call.receiveText().length.toString()) }
        }
        kotlinx.coroutines.coroutineScope {
            val stream = async { client.post("/stream") { setBody("a".repeat(1000)) }.bodyAsText() }
            streaming.await()
            assertEquals(0L, budget.inUse)
            assertEquals("1000", client.post("/fast") { setBody("b".repeat(1000)) }.bodyAsText())
            release.complete(Unit)
            assertEquals("1000", stream.await())
        }
        assertEquals(0L, budget.inUse)
    }

    private fun ApplicationTestBuilder.budgetApp(budget: RequestBodyBudget, timeouts: BodyReadTimeouts, hold: kotlinx.coroutines.CompletableDeferred<Unit>? = null) {
        install(ContentNegotiation) { json() }
        application {
            configureRequestErrors()
            configureRequestBodyLimits(4096, budget = budget, timeouts = timeouts)
        }
        routing {
            post("/read") {
                val text = call.receiveText()
                hold?.await()
                call.respondText(text.length.toString())
            }
            post("/ignore") { call.respondText("not read") }
        }
    }

    private fun trickle(first: Int, pause: Long, then: Int = 0, every: Long = 0) = object : OutgoingContent.WriteChannelContent() {
        override val contentType = ContentType.Text.Plain
        override suspend fun writeTo(channel: ByteWriteChannel) {
            channel.writeFully("s".repeat(first).toByteArray())
            channel.flush()
            kotlinx.coroutines.delay(pause)
            repeat(then) {
                channel.writeFully("t".toByteArray())
                channel.flush()
                kotlinx.coroutines.delay(every)
            }
        }
    }

    @Test
    fun `a body that stops arriving is 408 and gives its share back (UA-706)`() = testApplication {
        val budget = RequestBodyBudget(4096, perClient = 4096)
        budgetApp(budget, BodyReadTimeouts(idle = 300.milliseconds, total = 10.seconds))
        val stalled = client.post("/read") { header("Fly-Client-IP", "203.0.113.20"); setBody(trickle(first = 1000, pause = 5_000)) }
        assertEquals(HttpStatusCode.RequestTimeout, stalled.status)
        assertTrue("\"code\":\"REQUEST_TIMEOUT\"" in stalled.bodyAsText())
        assertEquals(0L, budget.inUse)
    }

    @Test
    fun `a body trickled under the idle limit still ends at the overall deadline (UA-706)`() = testApplication {
        val budget = RequestBodyBudget(4096, perClient = 4096)
        budgetApp(budget, BodyReadTimeouts(idle = 500.milliseconds, total = 1.seconds))
        val started = System.nanoTime()
        val trickled = client.post("/read") { header("Fly-Client-IP", "203.0.113.21"); setBody(trickle(first = 1, pause = 0, then = 100, every = 100)) }
        assertEquals(HttpStatusCode.RequestTimeout, trickled.status)
        assertTrue(System.nanoTime() - started < 8_000_000_000L, "the deadline didn't cut it off")
        assertEquals(0L, budget.inUse)
    }

    @Test
    fun `one client can hold only its share, so a slow one can't starve the others (UA-706)`() = testApplication {
        val budget = RequestBodyBudget(4000, perClient = 1000)
        val hold = kotlinx.coroutines.CompletableDeferred<Unit>()
        budgetApp(budget, BodyReadTimeouts(idle = 5.seconds, total = 30.seconds), hold)
        kotlinx.coroutines.coroutineScope {
            val held = async { client.post("/read") { header("Fly-Client-IP", "203.0.113.30"); setBody("a".repeat(900)) } }
            while (budget.inUseBy("ip:203.0.113.30") < 900) kotlinx.coroutines.delay(10)
            val sameClient = async { client.post("/read") { header("Fly-Client-IP", "203.0.113.30"); setBody("b".repeat(200)) } }
            val busy = sameClient.await()
            assertEquals(HttpStatusCode.ServiceUnavailable, busy.status)
            assertEquals("1", busy.headers[HttpHeaders.RetryAfter])
            val other = async { client.post("/read") { header("Fly-Client-IP", "198.51.100.30"); setBody("c".repeat(900)) } }
            while (budget.inUseBy("ip:198.51.100.30") < 900) kotlinx.coroutines.delay(10)
            assertEquals("not read", client.post("/ignore") { header("Fly-Client-IP", "203.0.113.30"); setBody("d".repeat(900)) }.bodyAsText())
            hold.complete(Unit)
            assertEquals("900", held.await().bodyAsText())
            assertEquals("900", other.await().bodyAsText())
        }
        assertEquals(0L, budget.inUse)
    }

    @Test
    fun `the budget keeps one client's share and the whole apart`() {
        val budget = RequestBodyBudget(1000, perClient = 600)
        assertTrue(budget.tryReserve("a", 600))
        assertFalse(budget.tryReserve("a", 1))
        assertTrue(budget.tryReserve("b", 400))
        assertFalse(budget.tryReserve("c", 1))
        assertEquals(0L, budget.inUseBy("c"))
        budget.release("a", 600)
        assertEquals(0L, budget.inUseBy("a"))
        assertTrue(budget.tryReserve("c", 600))
        assertEquals(1000L, budget.inUse)
    }
}
