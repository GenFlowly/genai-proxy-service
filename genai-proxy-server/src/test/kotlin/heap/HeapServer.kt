package com.genflowly.heap

import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/**
 * [ConversationHeapServer] over the DynamoDB at [database], in a JVM as production starts it: its heap (Dockerfile), and the collector it
 * gets on one CPU. Nothing asked of it waits without an end: a server or a database that stands still fails the test.
 */
class HeapServer(database: String, vararg options: String) : AutoCloseable {
    private val process = ProcessBuilder(
        listOf(
            "${System.getProperty("java.home")}/bin/java", "-Xmx512m", "-Xms256m", "-XX:+UseSerialGC", "-XX:ActiveProcessorCount=1",
            "-XX:+ExitOnOutOfMemoryError", *options, "-cp", System.getProperty("java.class.path"), "com.genflowly.heap.ConversationHeapServerKt", database,
        )
    ).redirectErrorStream(true).start()
    private val output = ArrayDeque<String>()
    private val listening = CompletableFuture<Int>()

    /** Reads for as long as the server runs, or it would stop at a full pipe. */
    private val reader = thread(isDaemon = true, name = "heap-server-output") {
        runCatching {
            process.inputStream.bufferedReader().forEachLine { line ->
                if (line.startsWith("PORT ")) listening.complete(line.removePrefix("PORT ").toInt())
                synchronized(output) {
                    if (output.size == OUTPUT_LINES) output.removeFirst()
                    output.addLast(line.take(OUTPUT_LINE_CHARS))
                }
            }
        }
        listening.completeExceptionally(IOException("the server ended before it listened"))
    }
    private val port: Int = try {
        listening.get(START.toSeconds(), TimeUnit.SECONDS)
    } catch (e: Exception) {
        close()
        throw AssertionError("The server didn't start within $START: ${e.cause ?: e}\n${lastOutput()}", e)
    }
    private val http: HttpClient = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(CONNECT).build()

    /** Null while it runs; 3 once it ran out of memory. */
    fun exitCode(): Int? = if (process.waitFor(300, TimeUnit.MILLISECONDS)) process.exitValue() else null

    /** How it ended, if it did, and the last lines it wrote: the failures it answered with 500 among them. */
    fun lastOutput(): String {
        if (!process.isAlive) reader.join(1_000)
        val state = if (process.isAlive) "runs" else "ended with ${process.exitValue()}"
        return "The server $state. Its last output:\n" + synchronized(output) { output.joinToString("\n") }
    }

    fun number(path: String): Long = send(HttpRequest.newBuilder(URI("http://127.0.0.1:$port$path"))).body().toLong()

    fun read(conversationId: String, holdMs: Long = 0, customerId: String = "CU-reader"): Int =
        get("chat?conversationId=$conversationId", holdMs, customerId)

    /**
     * One GET by a phone on a slow network, signed out without a [customerId]: it takes the headers,
     * nothing for [holdMs], then the rest. The status, or 0 when the server went away or was silent for [ANSWER].
     */
    fun get(path: String, holdMs: Long, customerId: String?): Int = get(path, customerId, mayBeCut = false) { Thread.sleep(holdMs) }

    /** One GET that takes the headers, then nothing while [hold] runs, then the rest, unless it [mayBeCut] by then and is. */
    private fun get(path: String, customerId: String?, mayBeCut: Boolean, hold: () -> Unit): Int = try {
        Socket().use { socket ->
            socket.receiveBufferSize = 16 * 1024
            socket.soTimeout = ANSWER.toMillis().toInt()
            socket.connect(InetSocketAddress("127.0.0.1", port), CONNECT.toMillis().toInt())
            socket.getOutputStream().write(("GET /api/v1/$path HTTP/1.1\r\nHost: h\r\n" +
                customerId?.let { "Authorization: Bearer $it\r\n" }.orEmpty() + "Connection: close\r\n\r\n").toByteArray())
            val input = socket.getInputStream()
            val buffer = ByteArray(64 * 1024)
            val first = input.read(buffer, 0, 1024)
            val status = if (first <= 0) 0 else String(buffer, 0, first).substringAfter(' ').take(3).toInt()
            hold()
            try {
                while (input.read(buffer) >= 0) Unit
            } catch (e: IOException) {
                if (!mayBeCut) throw e
            }
            status
        }
    } catch (e: IOException) {
        0
    }

    /** A turn of [customerId] in [conversationId] after [after]: its status once it ran. */
    fun turn(conversationId: String, after: String, customerId: String): Int = get("turn?conversationId=$conversationId&after=$after", 0, customerId)

    /** [path] over a chat of [customerId]'s with [after] as its end: the answer's status and body. */
    fun ask(path: String, conversationId: String, after: String, customerId: String): Pair<Int, String> =
        send(HttpRequest.newBuilder(URI("http://127.0.0.1:$port/api/v1/$path?conversationId=$conversationId&after=$after")).header("Authorization", "Bearer $customerId"))
            .let { it.statusCode() to it.body() }

    private fun send(request: HttpRequest.Builder): HttpResponse<String> = http.send(request.timeout(ANSWER).build(), HttpResponse.BodyHandlers.ofString())

    /** Whether [readers] customers at once all open [conversationId], who ask again when they are told to wait, as the apps do. */
    fun opensForAll(conversationId: String, readers: Int): Boolean {
        val end = System.nanoTime() + ANSWER.toNanos()
        return atOnce(readers) { n ->
            generateSequence { read(conversationId, customerId = "CU-$n") }.first { it != 503 || System.nanoTime() > end }
        } == mapOf(200 to readers)
    }

    /**
     * [readers] requests at once, where an answer that is taken with [Held.get] is left with the server but for its headers until all of
     * them have their status: what is admitted stays held while the others ask, however fast or slow the machine is.
     */
    fun heldAtOnce(readers: Int, request: Held.(Int) -> Int): Map<Int, Int> {
        val asked = CountDownLatch(readers)
        return atOnce(readers) { n -> Held(asked).run { try { request(n) } finally { hasStatus() } } }
    }

    inner class Held internal constructor(private val asked: CountDownLatch) {
        private var counted = false

        internal fun hasStatus() {
            if (!counted) asked.countDown()
            counted = true
        }

        /** The server gives up a client that takes nothing for long (`respondHeld`): on a slow machine that may be before all have asked. */
        fun get(path: String, customerId: String?): Int = this@HeapServer.get(path, customerId, mayBeCut = true) {
            hasStatus()
            asked.await(ALL_ANSWERS.toSeconds(), TimeUnit.SECONDS)
        }
    }

    /** [turns] turns at once, where the engine answers none until each of them runs or has been refused. */
    fun turnsHeldAtOnce(turns: Int, conversationId: String, after: String, customerOf: (Int) -> String): Map<Int, Int> {
        val refused = AtomicInteger()
        number("/engine/hold")
        val opener = thread(isDaemon = true, name = "heap-engine") {
            runCatching {
                while (refused.get() + number("/engine/running") < turns) Thread.sleep(50)
            }
            runCatching { number("/engine/answer") }
        }
        return atOnce(turns) { n -> turn(conversationId, after, customerOf(n)).also { refused.incrementAndGet() } }.also { opener.join() }
    }

    /** Whether nothing is held any more: a request gives back what it held a moment after its client has the last byte. */
    fun givesBackAll(): Boolean {
        val end = System.nanoTime() + CONNECT.toNanos()
        while (number("/held") + number("/held-threads") > 0) {
            if (System.nanoTime() > end) return false
            Thread.sleep(50)
        }
        return true
    }

    /** How many of [readers] [request]s at once ended in each status; a failure when they aren't all answered within [ALL_ANSWERS]. */
    fun atOnce(readers: Int, request: (Int) -> Int): Map<Int, Int> {
        val pool = Executors.newFixedThreadPool(readers) { Thread(it, "heap-reader").apply { isDaemon = true } }
        try {
            val answers = (1..readers).map { pool.submit<Int> { request(it) } }
            val end = System.nanoTime() + ALL_ANSWERS.toNanos()
            return answers.map {
                try {
                    it.get(end - System.nanoTime(), TimeUnit.NANOSECONDS)
                } catch (e: TimeoutException) {
                    throw AssertionError("${answers.count { answer -> !answer.isDone }} of $readers requests weren't answered within $ALL_ANSWERS", e)
                } catch (e: ExecutionException) {
                    throw e.cause ?: e
                }
            }.groupingBy { it }.eachCount()
        } finally {
            pool.shutdownNow()
        }
    }

    override fun close() {
        process.destroyForcibly().waitFor(10, TimeUnit.SECONDS)
    }

    private companion object {
        val START: Duration = Duration.ofSeconds(60)
        val CONNECT: Duration = Duration.ofSeconds(10)
        val ANSWER: Duration = Duration.ofSeconds(180)
        val ALL_ANSWERS: Duration = Duration.ofSeconds(240)
        const val OUTPUT_LINES = 40
        const val OUTPUT_LINE_CHARS = 2_000
    }
}
