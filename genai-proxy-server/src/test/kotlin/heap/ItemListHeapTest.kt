package com.genflowly.heap

import com.genflowly.contract.DynamoDbLocal
import com.genflowly.models.Instruction
import com.genflowly.models.ShareRole
import com.genflowly.service.ItemLists
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Tag

/**
 * Lists of instructions read at once in a JVM with production's heap (512 MB) by clients on slow
 * networks, with the default limits (UA-804). Without them, or reading every version to keep the
 * newest, this many readers end it.
 */
@Tag("contract")
class ItemListHeapTest {

    private val text = Content.TEXT.make(200_000)

    @Test
    fun `many readers of a large public set, and of accounts with many large versions, never run it out of memory`() {
        ItemLists.recreateTables()
        val lists = ItemLists(DynamoDbLocal.client)
        runBlocking {
            // 8 MB of texts anyone may read, one of them each from forty customers.
            for (n in 1..40) {
                lists.instructionRepository.saveInstruction(Instruction("INS-public$n", "CU-author$n", "Public $n", text, 1))
                lists.shares.shareEntityWithCustomer("INS-public$n", "PUBLIC", "CU-author$n", ShareRole.VIEW)
            }
            // Three accounts of 20 MB each, a twentieth of it their newest versions.
            for (owner in 1..3) for (n in 1..5) for (version in 1..20) {
                lists.instructionRepository.saveInstruction(Instruction("INS-$owner-$n", "CU-owner$owner", "Mine $n", text, version))
            }
        }

        HeapServer(*(System.getProperty("heapServerOptions")?.split(' ')?.toTypedArray() ?: emptyArray())).use { server ->
            fun alone(path: String, customerId: String?) = server.get(path, 0, customerId)
            assertEquals(200, alone("instructions", null))
            assertEquals(200, alone("instructions", "CU-owner1"))

            val public = server.atOnce(48) { server.get("instructions", 1500, if (it % 2 == 0) null else "CU-$it") }
            println("HEAP public set x48: $public")
            assertNull(server.exitCode(), "out of memory reading the public set: $public")
            assertEquals(setOf(200, 503), public.keys, "$public")

            val versions = server.atOnce(48) { server.get("instructions", 1500, "CU-owner${it % 3 + 1}") }
            println("HEAP many versions x48: $versions")
            assertNull(server.exitCode(), "out of memory reading accounts with many versions: $versions")
            assertTrue(setOf(200, 503).containsAll(versions.keys) && 200 in versions, "$versions")

            val every = server.atOnce(24) { server.get("instructions?all=true", 0, "CU-owner${it % 3 + 1}") }
            println("HEAP every version x24: $every")
            assertNull(server.exitCode(), "out of memory reading every version: $every")
            assertTrue(setOf(413, 503).containsAll(every.keys), "$every")

            assertEquals(413, alone("instructions?all=true", "CU-owner1"))
            assertEquals(0L, server.number("/held"))
            assertEquals(200, alone("instructions", null))
        }
    }
}
