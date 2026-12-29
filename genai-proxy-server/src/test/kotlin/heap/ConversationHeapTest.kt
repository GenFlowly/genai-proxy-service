package com.genflowly.heap

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.jupiter.api.Tag

/**
 * Whole conversations read at once in a JVM with production's heap (512 MB) by clients on slow
 * networks: with the default limits the server answers some, tells the rest to wait, and never runs
 * out of memory (UA-799). Without them this many readers end it.
 */
@Tag("contract")
class ConversationHeapTest : HeapTests() {

    @Test
    fun `many large reads at once end in 503, not in an out-of-memory error, and the server goes on`() {
        database.recreateTables()
        database.store("large", Content.TEXT, 16_000_000)
        database.store("logs", Content.LOG, 6_000_000)
        database.store("dense", Content.DENSE_LOG, 4_000_000)
        database.store("ordinary", Content.TEXT, 300_000)

        database.served(*heapServerOptions) { server ->
            for (id in listOf("large", "logs", "dense")) {
                assertEquals(200, server.read(id), "$id alone is answered")
                val statuses = server.heldAtOnce(24) { get("chat?conversationId=$id", "CU-$it") }
                println("HEAP $id x24: $statuses")
                assertNeverOutOfMemory(server, id, statuses)
                // 16 MB each, and nobody gives any of it back before all have asked: no more than nine fit.
                if (id == "large") assertTrue(statuses.getValue(200) <= 9 && 503 in statuses, "$id: $statuses")
            }
            assertTrue(server.opensForAll("ordinary", 40), "ordinary chats all open")
            assertTrue(server.givesBackAll())
            assertEquals(200, server.read("large"))
        }
    }

    /**
     * More than one read may hold (UA-818): each request keeps to a part of it. Its text takes two bytes a character in memory and one in
     * the database, so it weighs as twice as much plain text and is read in half the time.
     */
    @Test
    fun `a chat larger than one read may hold takes a turn, learns, forks, syncs and opens`() {
        database.recreateTables()
        // Ids as the Mac makes them: a push takes no others.
        fun id(n: Int) = "00000000-0000-4000-8000-%012d".format(n)
        val chat = "00000000-0000-4000-9000-000000000000"
        database.storeThread(chat, messages = 150, editors = 8, content = Content.TEXT, idOf = ::id)
        val last = id(149)
        // Prompts that follow no reply and have the same text: a page compares as many of them as it may read.
        database.store("copies", Content.TEXT, 20_000_000)

        database.served(*heapServerOptions) { server ->
            assertEquals(200, server.turn(chat, last, "CU-ada"))
            assertEquals(200 to "150", server.ask("learn", chat, last, "CU-ada"))
            val (synced, pulled) = server.ask("sync", chat, last, "CU-ada")
            assertTrue(synced == 200 && (pulled.toIntOrNull() ?: 0) > 151, "$synced: $pulled, with the turn just made and the Mac's message")
            // A page, its newest turns, the outline of all.
            for (view in listOf("chat?conversationId=$chat&limit=50", "chat?conversationId=$chat", "chat?conversationId=$chat&view=outline", "chat?conversationId=copies&limit=50")) {
                assertEquals(200, server.get(view, 0, "CU-ada"), view)
            }
            val (forked, fork) = server.ask("fork", chat, last, "CU-ada")
            assertEquals(200, forked, fork)
            val (copy, end) = fork.split(' ')
            assertEquals(200, server.turn(copy, end, "CU-ada"))

            // All of it at once, by several accounts. Eight of them open the chat, which together would take more than the heap.
            val statuses = server.heldAtOnce(15) {
                val customer = "CU-${it % 8}"
                when (it) {
                    1 -> server.turn(chat, last, customer)
                    2 -> server.ask("learn", chat, last, customer).first
                    3 -> server.ask("fork", chat, last, customer).first
                    4 -> server.ask("sync", chat, last, "CU-ada").first
                    5 -> get("chat?conversationId=$chat&limit=50", customer)
                    6 -> get("chat?conversationId=$chat&view=outline", customer)
                    7 -> get("chat?conversationId=copies&limit=50", customer)
                    else -> get("chat?conversationId=$chat", customer)
                }
            }
            println("HEAP long chat x15: $statuses")
            assertNeverOutOfMemory(server, chat, statuses, refusals = setOf(429, 503))
            assertTrue(server.givesBackAll())
            assertEquals(200, server.turn(chat, last, "CU-ada"))
        }
    }

    /** Every turn's thread is counted from the moment it is read, while it waits for its place among the running ones too. */
    @Test
    fun `many turns at once in a long chat end in 503, not in an out-of-memory error`() {
        database.recreateTables()
        database.storeThread("thread", messages = 29, editors = 12)

        database.served(*heapServerOptions) { server ->
            val last = "m00028"
            assertEquals(200, server.turn("thread", last, "CU-1"), "one alone is answered")
            val statuses = server.turnsHeldAtOnce(70, "thread", last) { "CU-${it % 12}" }
            println("HEAP turns x70: $statuses")
            assertNeverOutOfMemory(server, "70 turns", statuses)
            // 5.8 MB each, and none ends before all have asked: no more than eight fit.
            assertTrue(statuses.getValue(200) <= 8 && 503 in statuses, "$statuses")
            assertTrue(server.givesBackAll())
            assertEquals(200, server.turn("thread", last, "CU-1"))
        }
    }
}
