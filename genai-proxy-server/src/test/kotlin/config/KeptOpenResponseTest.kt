package com.genflowly.config

import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.server.response.respondText
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking

/** An answer that takes long keeps its connection busy until it is there (UA-897). */
class KeptOpenResponseTest {

    private val answer = CompletableDeferred<Result<String>>()

    private fun served(every: kotlin.time.Duration, test: suspend (io.ktor.client.HttpClient) -> Unit) = testApplication {
        routing {
            get("/answer") {
                try {
                    call.respondKeptOpen(answer, every) { """{"failed":"${it.message}"}""" }
                } catch (e: IllegalStateException) {
                    call.respondText(e.message!!, status = HttpStatusCode.BadGateway)
                }
            }
        }
        test(client)
    }

    @Test
    fun `a quick answer is the JSON alone`() {
        answer.complete(Result.success("""{"a":1}"""))
        served(5.seconds) { assertEquals("""{"a":1}""", it.get("/answer").bodyAsText()) }
    }

    @Test
    fun `a quick failure keeps its status`() {
        answer.complete(Result.failure(IllegalStateException("no")))
        served(5.seconds) { assertEquals(HttpStatusCode.BadGateway, it.get("/answer").status) }
    }

    /** Over a real connection: the test engine hands a response over only once it is whole. */
    private fun overHttp(test: suspend (InputStream) -> Unit) = runBlocking<Unit> {
        val server = embeddedServer(Netty, port = 0) {
            routing { get("/answer") { call.respondKeptOpen(answer, 20.milliseconds) { """{"failed":"${it.message}"}""" } } }
        }.start()
        try {
            val connection = URI("http://127.0.0.1:${server.engine.resolvedConnectors().first().port}/answer").toURL().openConnection() as HttpURLConnection
            connection.readTimeout = 10_000
            assertEquals(200, connection.responseCode)
            assertTrue(connection.contentType.startsWith("application/json"))
            connection.inputStream.use { test(it) }
        } finally {
            server.stop(0, 0)
        }
    }

    @Test
    fun `a slow answer comes behind spaces, sent while nothing is there yet`() = overHttp { body ->
        repeat(3) { assertEquals(' '.code, body.read()) }
        answer.complete(Result.success("""{"a":1}"""))
        assertEquals("""{"a":1}""", body.reader().readText().trim())
    }

    @Test
    fun `a failure after the status went out is said in the JSON`() = overHttp { body ->
        assertEquals(' '.code, body.read())
        answer.complete(Result.failure(IllegalStateException("late")))
        assertEquals("""{"failed":"late"}""", body.reader().readText().trim())
    }
}
