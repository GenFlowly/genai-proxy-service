package com.genflowly.service

import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_TABLE
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_INSTRUCTION_ID_KEY
import com.genflowly.DynamoDBConstants.PART_ID_KEY
import com.genflowly.repository.PartFollower
import com.genflowly.repository.PartFollowerRepository
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import software.amazon.awssdk.services.dynamodb.model.Delete
import software.amazon.awssdk.services.dynamodb.model.Update

/**
 * The PartFollowers index for tests: [repo] answers from [rows], applies the
 * marks as DynamoDB's conditions would, and builds the real index writes,
 * which a [FakeVersionStore] hands back through [onUpdate] and [onDelete].
 */
class FakeFollowers {
    /** Rows by (partId, instructionId). */
    val rows = linkedMapOf<Pair<String, String>, PartFollower>()
    private var clock = 0

    private val builder = PartFollowerRepository(mockk(relaxed = true))

    val repo: PartFollowerRepository = mockk<PartFollowerRepository>().also { repo ->
        coEvery { repo.followersOf(any()) } answers {
            rows.values.filter { it.partId == firstArg() }.sortedWith(compareBy({ it.createdAt.orEmpty() }, { it.instructionId }))
        }
        coEvery { repo.partsOf(any()) } answers { rows.values.filter { it.instructionId == firstArg() } }
        every { repo.changes(any(), any(), any(), any()) } answers { builder.changes(firstArg(), secondArg(), thirdArg(), arg(3)) }
        coEvery { repo.markPending(any(), any(), any(), any(), any()) } answers {
            val at = firstArg<String>() to secondArg<String>()
            val row = rows[at]
            if (row == null || (row.pendingRender ?: 0) > thirdArg<Int>()) return@answers false
            rows[at] = row.copy(pendingRender = thirdArg(), pendingBy = arg(3), failedCode = null, pendingAt = arg(4))
            true
        }
        coEvery { repo.clearPending(any(), any(), any()) } answers {
            val at = firstArg<String>() to secondArg<String>()
            val row = rows[at]
            if (row?.pendingRender == null || row.pendingRender > thirdArg<Int>()) return@answers false
            rows[at] = row.copy(pendingRender = null, pendingBy = null, failedCode = null, pendingAt = null)
            true
        }
        coEvery { repo.pendingBefore(any(), any()) } answers {
            rows.values.filter { it.pendingRender != null && it.failedCode == null && it.pendingAt.orEmpty() < firstArg<String>() }
                .sortedBy { it.pendingAt }.take(secondArg())
        }
        coEvery { repo.claimPending(any(), any(), any(), any()) } answers {
            val at = firstArg<String>() to secondArg<String>()
            val row = rows[at]
            if (row?.pendingRender == null || row.failedCode != null || row.pendingAt != thirdArg<String>()) return@answers false
            rows[at] = row.copy(pendingAt = arg(3))
            true
        }
        coEvery { repo.markFailed(any(), any(), any()) } answers {
            val at = firstArg<String>() to secondArg<String>()
            rows[at]?.let { rows[at] = it.copy(failedCode = thirdArg()) } != null
        }
        coEvery { repo.remove(any(), any()) } answers { if (rows.remove(firstArg<String>() to secondArg<String>()) != null) 1 else 0 }
        coEvery { repo.deleteForInstruction(any()) } answers {
            val gone = rows.keys.filter { it.second == firstArg<String>() }
            gone.forEach { rows.remove(it) }
            gone.size
        }
        coEvery { repo.deleteForPart(any()) } answers {
            val gone = rows.keys.filter { it.first == firstArg<String>() }
            gone.forEach { rows.remove(it) }
            gone.size
        }
    }

    /** Applies an index write a commit made. */
    fun onUpdate(update: Update) {
        if (update.tableName() != PART_FOLLOWERS_TABLE) return
        val at = update.key().getValue(PART_ID_KEY).s() to update.key().getValue(PART_FOLLOWER_INSTRUCTION_ID_KEY).s()
        val values = update.expressionAttributeValues()
        val existing = rows[at]
        rows[at] = (existing ?: PartFollower(at.first, at.second, "", createdAt = "%04d".format(++clock))).copy(
            mode = values.getValue(":m").s(),
            pinnedVersion = values[":v"]?.n()?.toInt(),
        )
    }

    fun onDelete(delete: Delete) {
        if (delete.tableName() != PART_FOLLOWERS_TABLE) return
        rows.remove(delete.key().getValue(PART_ID_KEY).s() to delete.key().getValue(PART_FOLLOWER_INSTRUCTION_ID_KEY).s())
    }

    fun of(partId: String, instructionId: String): PartFollower? = rows[partId to instructionId]
}
