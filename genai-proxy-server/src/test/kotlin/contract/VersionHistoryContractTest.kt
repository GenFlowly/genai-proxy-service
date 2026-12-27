package com.genflowly.contract

import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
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

    private companion object {
        /** 200 KB each: 2.4 MB, three pages. */
        const val VERSIONS = 12
    }
}
