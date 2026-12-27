package com.genflowly.heap

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.jupiter.api.Tag

/**
 * Whole conversations read at once in a JVM with production's heap (512 MB) by clients on slow
 * networks: with the default limits the server answers some, tells the rest to wait, and never runs
 * out of memory (UA-799). Without them this many readers end it.
 */
@Tag("contract")
class ConversationHeapTest {

    @Test
    fun `many large reads at once end in 503, not in an out-of-memory error, and the server goes on`() {
        HeapServer.recreateTables()
        Content.TEXT.store("large", 16_000_000)
        Content.LOG.store("logs", 6_000_000)
        Content.DENSE_LOG.store("dense", 4_000_000)
        Content.TEXT.store("too-large", 30_000_000)
        Content.TEXT.store("ordinary", 300_000)

        HeapServer(*(System.getProperty("heapServerOptions")?.split(' ')?.toTypedArray() ?: emptyArray())).use { server ->
            assertEquals(mapOf(200 to 1), server.readAtOnce("large", 1), "one alone is answered")
            for (id in listOf("large", "logs")) {
                val statuses = server.readAtOnce(id, 24, holdMs = 1500)
                println("HEAP $id x24: $statuses")
                assertNull(server.exitCode(), "out of memory reading $id: $statuses")
                assertEquals(setOf(200, 503), statuses.keys, "$id: $statuses")
            }
            for (id in listOf("dense", "too-large")) {
                assertEquals(mapOf(413 to 1), server.readAtOnce(id, 1), id)
                val statuses = server.readAtOnce(id, 24)
                assertNull(server.exitCode(), "out of memory reading $id: $statuses")
                assertTrue(setOf(413, 503).containsAll(statuses.keys), "$id: $statuses")
            }
            assertEquals(mapOf(200 to 40), server.readAtOnce("ordinary", 40), "ordinary chats all open")
            assertEquals(0L, server.number("/held"))
            assertTrue(server.readAtOnce("large", 1).keys == setOf(200))
        }
    }
}
