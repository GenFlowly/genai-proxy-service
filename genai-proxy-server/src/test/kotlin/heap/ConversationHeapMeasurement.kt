package com.genflowly.heap

import com.genflowly.repository.ConversationRepository
import com.genflowly.utils.HeapWeight
import io.mockk.mockk
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Timeout

/**
 * What one read of a conversation takes of the heap, by kind of content, beside what
 * [HeapWeight.ofOpened] says it takes: `./gradlew heapTest`. Run it after a change to how a conversation is
 * read or answered; the estimate must stay at or above the measured peak less one page
 * (ConversationReads.PAGE_HEAP_BYTES).
 */
@Tag("heap")
@Timeout(60, unit = TimeUnit.MINUTES)
class ConversationHeapMeasurement : HeapTests() {
    private val logger = KotlinLogging.logger("ConversationHeapMeasurement")

    /** Of a chat of tiny messages, so that nearly all a page takes is the chat's map. */
    @Test
    fun `the live peak of a page and of an outline`() {
        database.recreateTables()
        database.store("many", Content.TINY, 4_000_000)
        val estimate = runBlocking { ConversationRepository(database.client, logger, mockk()).messageHeads("many", "CU-reader").toList() }.sumOf(HeapWeight::ofHead)
        for (view in listOf("limit=50", "view=outline")) database.served("-Xmx3g", "-Dunlimited=true") { server ->
            server.read("none")
            server.number("/peak")
            Thread.sleep(500)
            val idle = server.number("/peak")
            val status = server.get("chat?conversationId=many&$view", 0, "CU-reader")
            println("HEAP $view: status=$status peak=${(server.number("/peak") - idle) / 1024} MiB, the map alone estimated=${estimate / 1024 / 1024} MiB")
        }
    }

    @Test
    fun `the live peak of one read`() {
        database.recreateTables()
        for ((content, megabytes) in listOf(1, 5, 10).map { Content.TEXT to it } + listOf(1, 5).flatMap { mb -> (Content.entries - Content.TEXT).map { it to mb } }) {
            val id = "$content-$megabytes"
            database.store(id, content, megabytes * 1_000_000)
            val estimate = runBlocking { ConversationRepository(database.client, logger, mockk()).messagesToOpen(id).toList() }.sumOf(HeapWeight::ofOpened)
            database.served("-Xmx3g", "-Dunlimited=true") { server ->
                server.read("none")
                server.number("/peak")
                Thread.sleep(500)
                val idle = server.number("/peak")
                val status = server.read(id)
                val peak = (server.number("/peak") - idle) / 1024
                println("HEAP $content %d MB: status=%d peak=%d MiB estimate=%d MiB".format(megabytes, status, peak, estimate / 1024 / 1024))
            }
        }
    }
}
