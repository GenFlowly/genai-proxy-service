package com.genflowly.contract

import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.EntityVersionRepository.VersionRow
import com.genflowly.service.Publication
import com.genflowly.service.Published
import com.genflowly.service.VersionedAdapter
import com.genflowly.service.VersioningService
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The version history of an item whose snapshots are more than one Query
 * reads (1 MB) on DynamoDB Local. The history leaves the snapshots out, but
 * they count towards that 1 MB (UA-795).
 */
@Tag("contract")
class VersionHistoryContractTest {

    private val type = VersionedType.AGENT
    private val owner = "CU-ada"
    private val id = "GRP-1"

    private val versions = EntityVersionRepository(DynamoDbLocal.client, KotlinLogging.logger("VersionHistoryContractTest"))

    private val adapter = object : VersionedAdapter {
        override val type = this@VersionHistoryContractTest.type
        override suspend fun published(customerId: String, id: String) =
            Published(owner, VERSIONS, JsonPrimitive("v$VERSIONS"), editable = customerId == owner).takeIf { id == this@VersionHistoryContractTest.id }
        override fun normalize(snapshot: JsonElement) = snapshot
        override suspend fun publish(
            authorId: String, id: String, published: Published?, snapshot: JsonElement, version: Int, bearerToken: String?
        ) = Publication(emptyList(), snapshot)
        override suspend fun render(customerId: String, snapshot: JsonElement, ownerId: String) = snapshot.toString()
    }

    private val service = VersioningService(versions, null, listOf(adapter))

    @BeforeTest
    fun setUp() = runTest {
        DynamoDbLocal.recreate(ENTITY_VERSIONS_TABLE)
        (1..VERSIONS).forEach { version ->
            versions.putVersionIfAbsent(
                type, id,
                VersionRow(version, owner, owner, "2026-12-01T00:00:00Z", "COMMIT", snapshot = "\"${"x".repeat(200_000)}\"")
            )
        }
    }

    @Test
    fun `a history page is full, and names where the next one starts`() = runTest {
        val first = service.history(owner, type, id, before = null, limit = 10)

        assertEquals((12 downTo 3).toList(), first.versions.map { it.version })
        assertEquals(3, first.nextBefore)

        val last = service.history(owner, type, id, before = first.nextBefore, limit = 10)

        assertEquals(listOf(2, 1), last.versions.map { it.version })
        assertNull(last.nextBefore)
    }

    @Test
    fun `listVersions never answers with more than asked`() = runTest {
        assertEquals((12 downTo 4).toList(), versions.listVersions(type, id, before = null, limit = 9).map { it.version })
        assertEquals((7 downTo 1).toList(), versions.listVersions(type, id, before = 8, limit = 7).map { it.version })
    }

    @Test
    fun `the last edit is found below however many versions a part's changes made, for the item and version asked alone (UA-848)`() = runTest {
        val instruction = VersionedType.INSTRUCTION
        fun time(version: Int) = "2026-12-02T00:00:%02dZ".format(version)
        suspend fun made(id: String, version: Int, reason: VersionReason) =
            versions.putVersionIfAbsent(instruction, id, VersionRow(version, owner, owner, time(version), reason.name, snapshot = "\"${"x".repeat(100_000)}\""))
        made("INS-1", 1, VersionReason.CREATED)
        made("INS-1", 2, VersionReason.COMMITTED)
        (3..40).forEach { made("INS-1", it, if (it % 2 == 0) VersionReason.PART_UPDATED else VersionReason.PART_REMOVED) }
        made("INS-1", 41, VersionReason.IMPORTED)
        versions.saveDraft(instruction, "INS-1", owner, 41, "\"draft\"", expectedRev = null)
        made("INS-2", 40, VersionReason.PART_UPDATED)

        suspend fun edited(id: String, version: Int) = versions.changedAt(instruction, id, version, VersionReason.OF_A_PART)
        assertEquals(listOf(time(41), time(2), time(2), time(1)), listOf(41, 40, 3, 1).map { edited("INS-1", it) })
        assertEquals(listOf(null, null, null), listOf(edited("INS-1", 42), edited("INS-2", 40), edited("INS-3", 1)))
        assertEquals(time(39), service.editedAt(instruction, "INS-2", 40, madeAt = time(39)))

        versions.putVersionIfAbsent(instruction, "INS-1", VersionRow(42, owner, owner, time(42), VersionReason.IMPORTED.name, snapshot = "\"x\"", editedAt = time(5)))
        assertEquals(time(5), edited("INS-1", 42), "a pushed edit counts from when it was made")
        assertEquals(time(42), versions.listVersions(instruction, "INS-1", null, 1).single().createdAt)
    }

    private companion object {
        /** 200 KB each: 2.4 MB, three pages. */
        const val VERSIONS = 12
    }
}
