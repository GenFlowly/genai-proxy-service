package com.genflowly.config

import com.genflowly.models.Prompt
import com.genflowly.models.api.GetConversationResponse
import com.genflowly.models.api.PromptAndResponse
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.response.respond
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout

/** An answer that holds its share of the reads' budget until the client has it, on a real server and sockets (UA-799). */
class HeldResponseTest {

    private val reads = ConversationReads()
    private val answer = GetConversationResponse(
        listOf(PromptAndResponse(Prompt("", "", "é — \"quoted\" ".repeat(400_000)), emptyList(), null, null, "m1")), title = "T"
    )
    private val held = 40L * 1024 * 1024

    private val server = embeddedServer(Netty, port = 0) {
        install(ContentNegotiation) { json() }
        routing {
            get("/plain") { call.respond(answer) }
            get("/held") {
                reads.leased("client") {
                    reads.current()!!.hold(held)
                    call.respondHeld(GetConversationResponse.serializer()) { answer }
                }
            }
            get("/impatient") {
                reads.leased("client") {
                    reads.current()!!.hold(held)
                    call.respondHeld(GetConversationResponse.serializer(), patience = { 500.milliseconds }) { answer }
                }
            }
        }
    }.start(wait = false)
    private val port = runBlocking { server.engine.resolvedConnectors().first().port }

    @AfterTest
    fun stop() = server.stop(0, 0)

    private fun get(path: String): HttpResponse<String> =
        HttpClient.newHttpClient().send(HttpRequest.newBuilder(URI("http://127.0.0.1:$port$path")).build(), HttpResponse.BodyHandlers.ofString())

    /** A client that asks for [path], takes the headers and then nothing more. */
    private fun stalled(path: String) = Socket().apply {
        receiveBufferSize = 16 * 1024
        connect(InetSocketAddress("127.0.0.1", this@HeldResponseTest.port))
        getOutputStream().write("GET $path HTTP/1.1\r\nHost: h\r\n\r\n".toByteArray())
        assertTrue(getInputStream().read(ByteArray(512)) > 0)
    }

    private suspend fun awaitReleased() = withTimeout(1.minutes) { while (reads.inUse > 0) delay(20) }

    @Test
    fun `the answer is the one call respond would send, with its length`() = runBlocking<Unit> {
        val plain = get("/plain")
        val held = get("/held")
        assertEquals(plain.body(), held.body())
        assertEquals(plain.headers().firstValue("content-type"), held.headers().firstValue("content-type"))
        assertEquals(held.body().toByteArray().size.toLong(), held.headers().firstValueAsLong("content-length").asLong)
        awaitReleased()
    }

    @Test
    fun `what the client hasn't taken stays held, no more than that, and goes when it hangs up`() = runBlocking<Unit> {
        val size = get("/plain").body().toByteArray().size
        stalled("/held").use {
            delay(1.seconds)
            assertTrue(reads.inUse in 1L..size.toLong(), "${reads.inUse} held of an answer of $size")
        }
        awaitReleased()
    }

    @Test
    fun `a client that takes nothing for too long loses its share while still connected`() = runBlocking<Unit> {
        // Sooner than the 10 s after which the server drops a connection that takes nothing.
        stalled("/impatient").use { withTimeout(5.seconds) { awaitReleased() } }
    }
}
