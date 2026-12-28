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
            for (id in listOf("large", "logs", "dense")) {
                assertEquals(mapOf(200 to 1), server.readAtOnce(id, 1), "$id alone is answered")
                val statuses = server.readAtOnce(id, 24, holdMs = 1500)
                println("HEAP $id x24: $statuses")
                assertNull(server.exitCode(), "out of memory reading $id: $statuses")
                assertEquals(setOf(200, 503), statuses.keys, "$id: $statuses")
            }
            assertEquals(mapOf(200 to 1), server.readAtOnce("too-large", 1), "its newest turns")
            for (request in listOf("chat?conversationId=too-large", "chat?conversationId=too-large&limit=50", "chat?conversationId=too-large&view=outline")) {
                val statuses = server.atOnce(24) { server.get(request, holdMs = 0, "CU-$it") }
                println("HEAP $request x24: $statuses")
                assertNull(server.exitCode(), "out of memory reading $request: $statuses")
                assertTrue(200 in statuses.keys && setOf(200, 503).containsAll(statuses.keys), "$request: $statuses")
            }
            assertEquals(mapOf(200 to 40), server.readAtOnce("ordinary", 40), "ordinary chats all open")
            assertEquals(0L, server.number("/held"))
            assertTrue(server.readAtOnce("large", 1).keys == setOf(200))
        }
    }

    /** Ten times what one read may hold (UA-818): each request keeps to a part of it. */
    @Test
    fun `a chat of 60 MB takes a turn, learns, forks, syncs and opens`() {
        HeapServer.recreateTables()
        // Ids as the Mac makes them: a push takes no others.
        fun id(n: Int) = "00000000-0000-4000-8000-%012d".format(n)
        val chat = "00000000-0000-4000-9000-000000000000"
        HeapServer.storeThread(chat, messages = 300, editors = 8, idOf = ::id)
        val last = id(299)

        HeapServer().use { server ->
            assertEquals(200, server.turn(chat, last, "CU-ada"))
            assertEquals(200 to "300", server.ask("learn", chat, last, "CU-ada"))
            val (synced, pulled) = server.ask("sync", chat, last, "CU-ada")
            assertTrue(synced == 200 && (pulled.toIntOrNull() ?: 0) > 301, "$synced: $pulled, with the turn just made and the Mac's message")
            for (view in listOf("chat?conversationId=$chat&limit=50", "chat?conversationId=$chat", "chat?conversationId=$chat&view=outline")) {
                assertEquals(200, server.get(view, 0, "CU-ada"), view)
            }
            val (forked, fork) = server.ask("fork", chat, last, "CU-ada")
            assertEquals(200, forked, fork)
            val (copy, end) = fork.split(' ')
            assertEquals(200, server.turn(copy, end, "CU-ada"))

            // All of it at once, by several accounts. Two forks are as many copies as the database in the container has memory for.
            val statuses = server.atOnce(40) {
                val customer = "CU-${it % 8}"
                when (it % 5) {
                    0 -> server.turn(chat, last, customer)
                    1 -> server.ask("learn", chat, last, customer).first
                    2 -> server.ask(if (it < 10) "fork" else "learn", chat, last, customer).first
                    3 -> if (it == 3) server.ask("sync", chat, last, "CU-ada").first else server.get("chat?conversationId=$chat&limit=50", 0, customer)
                    else -> server.get("chat?conversationId=$chat", 300, customer)
                }
            }
            println("HEAP 60 MB x40: $statuses")
            assertNull(server.exitCode(), "out of memory: $statuses")
            assertTrue(200 in statuses.keys && setOf(200, 429, 503).containsAll(statuses.keys), "$statuses")
            assertEquals(0L to 0L, server.number("/held") to server.number("/held-threads"))
            assertEquals(200, server.turn(chat, last, "CU-ada"))
        }
    }

    /** Every turn's thread is counted from the moment it is read, while it waits for its place among the running ones too. */
    @Test
    fun `many turns at once in a long chat end in 503, not in an out-of-memory error`() {
        HeapServer.recreateTables()
        HeapServer.storeThread("thread", messages = 29, editors = 12)

        HeapServer().use { server ->
            val last = "m00028"
            assertEquals(200, server.turn("thread", last, "CU-1"), "one alone is answered")
            for (turns in listOf(24, 70)) {
                val statuses = server.atOnce(turns) { server.turn("thread", last, "CU-${it % 12}") }
                println("HEAP turns x$turns: $statuses")
                assertNull(server.exitCode(), "out of memory: $statuses")
                assertEquals(setOf(200, 503), statuses.keys, "$statuses")
            }
            assertEquals(0L to 0L, server.number("/held") to server.number("/held-threads"))
            assertEquals(200, server.turn("thread", last, "CU-1"))
        }
    }
}
