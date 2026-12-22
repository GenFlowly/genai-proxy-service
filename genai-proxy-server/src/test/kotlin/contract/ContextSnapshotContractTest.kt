package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.repository.ContextSnapshot
import com.genflowly.repository.ContextSnapshotRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.TurnIds
import com.genflowly.service.SnapshotDoc
import com.genflowly.service.SnapshotItem
import com.genflowly.service.SnapshotTimelineLine
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The ContextSnapshots table on DynamoDB Local: a snapshot reads back whole,
 * a fold is queued once per reply, the sparse pending index is the work
 * queue, and deleting a conversation empties its partition.
 */
@Tag("contract")
class ContextSnapshotContractTest {

    private val logger = KotlinLogging.logger("ContextSnapshotContractTest")
    private val repo = ContextSnapshotRepository(DynamoDbLocal.client, logger)

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(CONTEXT_SNAPSHOTS_TABLE)

    private fun snapshot(conversation: String, reply: String, turn: Int) = ContextSnapshot(
        conversationId = conversation, customerId = "CU1", replyId = reply, userMessageId = "u$turn", turn = turn,
        basedOn = "a3", foldsFromTurn = 4, rebuiltAtTurn = 3, foldsSinceRebuild = 1,
        turns = (1..turn).associateWith { TurnIds("u$it", "a$it") }, authors = setOf("CU1", "CU2"),
        doc = SnapshotDoc(goal = "Plan", facts = listOf(SnapshotItem("Budget 2000", 2)), timeline = listOf(SnapshotTimelineLine(1, 3, "planning"))),
        tokensEstimate = 120, vendor = "OPENAI", model = "gpt-5.4-nano", updatedAt = "2026-12-21T00:00:00Z",
    )

    @Test
    fun `a snapshot reads back as written`() = runTest {
        val written = snapshot("C1", "a6", 6)
        repo.put(written)
        assertEquals(written, repo.get("C1", "a6"))
        assertNull(repo.get("C1", "a3"))
    }

    @Test
    fun `a fold is queued once per reply and drained through the pending index`() = runTest {
        val due = Instant.now().minusSeconds(5)
        assertTrue(repo.claimPending("CU1", "C1", "a6", due))
        assertFalse(repo.claimPending("CU1", "C1", "a6", due))
        repo.put(snapshot("C1", "a3", 3))

        val pending = repo.duePending(Instant.now(), 10)
        assertEquals(listOf("a6"), pending.map { it.replyId })
        assertEquals("CU1", pending.single().customerId)
        assertEquals(1, repo.startPendingAttempt("C1", "a6", 60))
        assertEquals(emptyList(), repo.duePending(Instant.now(), 10), "the attempt pushed it out")
        assertEquals(listOf("a3"), repo.listForConversation("C1").map { it.replyId }, "pending rows are not snapshots")

        repo.deletePending("C1", "a6")
        assertNull(repo.startPendingAttempt("C1", "a6", 60))
    }

    @Test
    fun `deleting a conversation empties its partition and nothing else`() = runTest {
        repo.put(snapshot("C1", "a3", 3))
        repo.put(snapshot("C1", "a6", 6))
        repo.claimPending("CU1", "C1", "a9", Instant.now())
        repo.put(snapshot("C2", "a3", 3))

        val deleted = PurgeRepository(DynamoDbLocal.client, logger).deleteContextSnapshots("C1")

        assertEquals(3, deleted)
        assertEquals(emptyList(), repo.listForConversation("C1"))
        assertEquals(listOf("a3"), repo.listForConversation("C2").map { it.replyId })
    }
}
