package com.genflowly.heap

import com.genflowly.models.FrozenPart
import com.genflowly.models.Instruction
import com.genflowly.models.Part
import com.genflowly.models.PartBlock
import com.genflowly.models.TextBlock
import com.genflowly.service.ItemLists
import com.genflowly.utils.HeapWeight
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Timeout

/**
 * What one list of instructions, or one page of parts, takes of the heap beside what [HeapWeight]
 * says it takes: `./gradlew heapTest`. Run it after a change to how they are read or answered; the
 * estimate must stay at or above the measured peak less one page (ConversationReads.PAGE_HEAP_BYTES).
 */
@Tag("heap")
@Timeout(60, unit = TimeUnit.MINUTES)
class ItemListHeapMeasurement : HeapTests() {

    @Test
    fun `the live peak of one list`() {
        val megabyte = 1_000_000
        for (content in listOf(Content.LATIN, Content.TEXT, Content.CONTROL)) {
            val size = if (content == Content.CONTROL) 60_000 else 180_000
            measure("$content instructions", "instructions", (0 until 8 * megabyte / size).map { Instruction("INS-$it", "CU-ada", "Name", content.make(size), 1) })
            // Its blocks are stored as JSON, where a control character takes six: past what a row may hold.
            if (content == Content.CONTROL) continue
            // Half its text in its own block, half in a part's frozen text: every copy a published version keeps.
            measure("$content with parts", "instructions", (0 until 4 * megabyte / size).map { n ->
                val own = content.make(size / 2)
                Instruction(
                    "INS-$n", "CU-ada", "Name", own + own, 1, blocks = listOf(TextBlock(own), PartBlock("PRT-$n", 1)),
                    frozen = mapOf("PRT-$n" to FrozenPart("Part", 1, own)),
                )
            })
        }
        measure("TINY instructions", "instructions", (0 until 4_000).map { Instruction("INS-$it", "CU-ada", "Name", "ok", 1) })
        measure("TEXT parts", "parts?limit=200", (0 until 60).map { Part("PRT-$it", "CU-ada", "Name", Content.TEXT.make(100_000), 1) })
    }

    private fun measure(what: String, path: String, items: List<Any>) {
        ItemLists.recreateTables(database)
        val lists = ItemLists(database.client)
        val estimate = items.sumOf { item ->
            runBlocking {
                when (item) {
                    is Instruction -> HeapWeight.ofInstruction(item).also { lists.instructionRepository.saveInstruction(item) }
                    is Part -> HeapWeight.ofPart(item).also { lists.versions.transact(listOf(lists.partRepository.versionPut(item)), "part") }
                    else -> error("Neither an instruction nor a part: $item")
                }
            }
        }
        database.served("-Xmx3g", "-Dunlimited=true") { server ->
            server.get(path, 0, "CU-none")
            server.number("/peak")
            Thread.sleep(500)
            val idle = server.number("/peak")
            val status = server.get(path, 0, "CU-ada")
            val peak = (server.number("/peak") - idle) / 1024
            println("HEAP $what x${items.size}: status=$status peak=$peak MiB estimate=${estimate / 1024 / 1024} MiB")
        }
    }
}
