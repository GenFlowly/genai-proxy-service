package com.genflowly.repository

import com.genflowly.models.api.CustomerMemory
import com.genflowly.models.api.MemoryChange
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * A memory's old change log as versions: each change is one, where the
 * memory applied after it is worked back from where it applies now, and its
 * text forward from the first change.
 */
class MemoryHistoryTest {

    private val profile = MemoryPlacement(null, MemoryKind.CORE)
    private val inA = MemoryPlacement("PRJa", MemoryKind.EPISODIC)
    private val inB = MemoryPlacement("PRJb", MemoryKind.EPISODIC)

    private fun memory(text: String, vararg placements: MemoryPlacement) = CustomerMemory(
        memoryId = "MEM#1", text = text, kind = placements.first().kind, sourceType = MemorySourceType.CONVERSATION,
        sourceId = "CONV1", createdAt = "2026-09-01T00:00:00Z", updatedAt = "2026-11-01T00:00:00Z",
        placements = placements.toList(), version = 3, tracked = true,
    )

    private fun snapshots(rows: List<EntityVersionRepository.VersionRow>) = rows.map { MemorySnapshot.decode(it.snapshot)!! }

    @Test
    fun `a memory with no log is one version, as it is now`() {
        val rows = MemoryHistory.replay("CU1", memory("Short answers.", profile), emptyList())

        assertEquals(listOf(1), rows.map { it.version })
        assertEquals("BASELINE" to "CONV1", rows.single().reason to rows.single().details["conversationId"])
        assertEquals(MemorySnapshot("Short answers.", listOf(profile)), snapshots(rows).single())
    }

    @Test
    fun `moves, copies and removals are worked back from where it applies now`() {
        val changes = listOf(
            MemoryChange("c1", MemoryChangeType.LEARNED, "t1", version = 1, text = "Report due Dec 12.", conversationId = "CONV1", runId = "RUN1"),
            MemoryChange("c2", MemoryChangeType.COPIED, "t2", from = listOf(inA), to = listOf(inB)),
            MemoryChange("c3", MemoryChangeType.EDITED_BY_YOU, "t3", version = 2, text = "Report due Dec 15.", previousText = "Report due Dec 12."),
            MemoryChange("c4", MemoryChangeType.REMOVED_FROM_PROJECT, "t4", from = listOf(inA), to = emptyList()),
            MemoryChange("c5", MemoryChangeType.MOVED, "t5", from = listOf(inB), to = listOf(profile)),
        )

        val rows = MemoryHistory.replay("CU1", memory("Report due Dec 15.", profile), changes)

        assertEquals(
            listOf(
                MemorySnapshot("Report due Dec 12.", listOf(inA)),
                MemorySnapshot("Report due Dec 12.", listOf(inA, inB)),
                MemorySnapshot("Report due Dec 15.", listOf(inA, inB)),
                MemorySnapshot("Report due Dec 15.", listOf(inB)),
                MemorySnapshot("Report due Dec 15.", listOf(profile)),
            ),
            snapshots(rows),
        )
        assertEquals(listOf("LEARNED", "COPIED", "COMMITTED", "REMOVED_FROM_PROJECT", "MOVED"), rows.map { it.reason })
        assertEquals(listOf("System", "CU1", "CU1", "CU1", "CU1"), rows.map { it.authorId })
        assertEquals("RUN1", rows.first().details["runId"])
    }

    @Test
    fun `a memory that drifted from its log gets one more version, as it is now`() {
        val changes = listOf(MemoryChange("c1", MemoryChangeType.LEARNED, "t1", version = 1, text = "Old text."))

        val rows = MemoryHistory.replay("CU1", memory("New text.", profile), changes)

        assertEquals(listOf("LEARNED", "BASELINE"), rows.map { it.reason })
        assertEquals("New text.", snapshots(rows).last().text)
    }

    @Test
    fun `the pages see each version's change, its text only when the text changed`() {
        val rows = MemoryHistory.replay(
            "CU1", memory("Report due Dec 12.", inA, inB),
            listOf(
                MemoryChange("c1", MemoryChangeType.LEARNED, "t1", version = 1, text = "Report due Dec 12.", messageId = "M2", reason = "States it"),
                MemoryChange("c2", MemoryChangeType.COPIED, "t2", from = listOf(inA), to = listOf(inB)),
            ),
        ) + EntityVersionRepository.VersionRow(
            version = 3, ownerId = "CU1", authorId = "CU1", createdAt = "t3", reason = "COMMITTED",
            snapshot = MemorySnapshot("Report due Dec 15.", listOf(inB)).encode(),
        )

        val (learned, copied, committed) = MemoryHistory.changesOf(rows)

        assertEquals(MemoryChangeType.LEARNED to "States it", learned.type to learned.reason)
        assertEquals("Report due Dec 12.", learned.text)
        assertEquals(MemoryChangeType.COPIED to null, copied.type to copied.text)
        assertEquals(listOf(inB), copied.to)
        assertEquals(MemoryChangeType.EDITED_BY_YOU, committed.type)
        assertEquals("Report due Dec 12." to "Report due Dec 15.", committed.previousText to committed.text)
        assertEquals(listOf(inA), committed.from, "a commit that dropped a project shows where it left")
        assertNull(committed.to)
    }
}
