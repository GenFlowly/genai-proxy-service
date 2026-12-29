package com.genflowly.heap

import com.genflowly.models.Instruction
import com.genflowly.models.ShareRole
import com.genflowly.service.ItemLists
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Tag

/**
 * Lists of instructions read at once in a JVM with production's heap (512 MB) by clients on slow
 * networks, with the default limits (UA-804). Without them, or reading every version to keep the
 * newest, this many readers end it.
 */
@Tag("contract")
class ItemListHeapTest : HeapTests() {

    private val text = Content.TEXT.make(200_000)

    @Test
    fun `many readers of a large public set, and of accounts with many large versions, never run it out of memory`() {
        ItemLists.recreateTables(database)
        val lists = ItemLists(database.client)
        runBlocking {
            // 8 MB of texts anyone may read, one of them each from forty customers.
            for (n in 1..40) {
                lists.instructionRepository.saveInstruction(Instruction("INS-public$n", "CU-author$n", "Public $n", text, 1))
                lists.shares.shareEntityWithCustomer("INS-public$n", "PUBLIC", "CU-author$n", ShareRole.VIEW)
            }
            // Three accounts of 18 MB each, an eighteenth of it their newest versions.
            for (owner in 1..3) for (n in 1..5) for (version in 1..18) {
                lists.instructionRepository.saveInstruction(Instruction("INS-$owner-$n", "CU-owner$owner", "Mine $n", text, version))
            }
        }

        database.served(*heapServerOptions) { server ->
            fun alone(path: String, customerId: String?) = server.get(path, 0, customerId)
            assertEquals(200, alone("instructions", null))
            assertEquals(200, alone("instructions", "CU-owner1"))

            val public = server.heldAtOnce(48) { get("instructions", if (it % 2 == 0) null else "CU-$it") }
            println("HEAP public set x48: $public")
            assertNeverOutOfMemory(server, "the public set", public)
            // Nobody gives any of it back before all have asked, and 48 of them don't fit.
            assertTrue(503 in public, "$public")

            // The newest version of each, and every version, which is more than one answer may hold.
            val versions = server.heldAtOnce(16) {
                val all = it % 2 == 0
                get(if (all) "instructions?all=true" else "instructions", "CU-owner${it % 3 + 1}").also { status ->
                    assertTrue(status in setOf(if (all) 413 else 200, 503), "all=$all: $status")
                }
            }
            println("HEAP many versions x16: $versions")
            assertNeverOutOfMemory(server, "accounts with many versions", versions, refusals = setOf(413, 503))

            assertEquals(413, alone("instructions?all=true", "CU-owner1"))
            assertTrue(server.givesBackAll())
            assertEquals(200, alone("instructions", null))
        }
    }
}
