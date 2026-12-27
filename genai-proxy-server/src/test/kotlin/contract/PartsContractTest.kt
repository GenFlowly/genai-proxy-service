package com.genflowly.contract

import kotlinx.coroutines.flow.toList
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_TABLE
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_INSTRUCTION_ID_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_MODE_KEY
import com.genflowly.DynamoDBConstants.PART_ID_KEY
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE
import com.genflowly.models.Part
import com.genflowly.models.PartBlock
import com.genflowly.models.VersionedType
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.EntityVersionRepository.VersionRow
import com.genflowly.repository.PartFollowerRepository
import com.genflowly.repository.PartRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.models.ShareRole
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Parts on DynamoDB Local: versions read back latest first and by creator, a
 * version is written once, a part deletes whole, a customer's drafts are
 * found by kind through the versions index, and the followers index is read
 * and emptied by part and by instruction, as the account purge does.
 */
@Tag("contract")
class PartsContractTest {

    private val logger = KotlinLogging.logger("PartsContractTest")
    private val parts = PartRepository(DynamoDbLocal.client, logger)
    private val versions = EntityVersionRepository(DynamoDbLocal.client, logger)
    private val followers = PartFollowerRepository(DynamoDbLocal.client)
    private val purge = PurgeRepository(DynamoDbLocal.client, logger)
    private val shares = ShareRepository(DynamoDbLocal.client, logger)

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(PART_TABLE, ENTITY_VERSIONS_TABLE, PART_FOLLOWERS_TABLE, INSTRUCTION_TABLE, SHARED_INSTRUCTIONS_TABLE)

    private fun follow(partId: String, instructionId: String, mode: String = PartFollowerRepository.MODE_LATEST) {
        DynamoDbLocal.client.putItem {
            it.tableName(PART_FOLLOWERS_TABLE).item(
                mapOf(
                    PART_ID_KEY to AttributeValue.builder().s(partId).build(),
                    PART_FOLLOWER_INSTRUCTION_ID_KEY to AttributeValue.builder().s(instructionId).build(),
                    PART_FOLLOWER_MODE_KEY to AttributeValue.builder().s(mode).build(),
                )
            )
        }
    }

    @Test
    fun `the latest of many parts reads by id, a missing one left out`() = runTest {
        versions.transact(
            (1..30).flatMap { n -> (1..2).map { v -> parts.versionPut(Part("PRT-$n", "CU1", "Part $n", "v$v of $n", v)) } },
            "seed",
        )
        val ids = (1..30).map { "PRT-$it" } + "PRT-none"

        val heads = parts.heads(ids)
        val latest = parts.rowsOf(heads).toList()

        assertEquals((1..30).map { "PRT-$it" to "Part $it" }, heads.map { it.id to it.name })
        assertEquals((1..30).map { "PRT-$it" }, latest.map { it.id })
        assertTrue(latest.all { it.version == 2 && it.text == "v2 of ${it.id.removePrefix("PRT-")}" })
        assertEquals(latest, parts.rowsOf(heads).toList())
    }

    @Test
    fun `a part's versions read back latest first and by creator, once each, and delete together`() = runTest {
        versions.transact(
            listOf(
                parts.versionPut(Part("PRT-1", "CU1", "Citations", "one", 1)),
                parts.versionPut(Part("PRT-1", "CU1", "Citations", "two", 2)),
                parts.versionPut(Part("PRT-2", "CU2", "Other", "x", 1)),
            ),
            "seed",
        )

        assertEquals(2, parts.getLatestVersion("PRT-1", consistent = true))
        assertEquals("two", parts.getLatest("PRT-1", consistent = true)!!.text)
        assertEquals(listOf(1, 2), parts.listVersions("PRT-1").map { it.version })
        assertEquals(setOf("PRT-1"), parts.headsBy("CU1").map { it.id }.toSet())
        assertFalse(versions.transact(listOf(parts.versionPut(Part("PRT-1", "CU1", "Citations", "again", 2))), "rewrite v2"))
        assertEquals("two", parts.get("PRT-1", 2, consistent = true)!!.text)

        assertEquals(2, parts.delete("PRT-1"))
        assertNull(parts.getLatestVersion("PRT-1", consistent = true))
        assertEquals(1, parts.getLatestVersion("PRT-2", consistent = true))
    }

    @Test
    fun `a version the encoding store step stamped reads as synced`() = runTest {
        versions.transact(
            listOf(parts.versionPut(Part("PRT-1", "CU1", "Citations", "one", 1)), parts.versionPut(Part("PRT-1", "CU1", "Citations", "two", 2))),
            "seed",
        )
        DynamoDbLocal.client.updateItem {
            it.tableName(PART_TABLE)
                .key(mapOf(PART_ID_KEY to AttributeValue.builder().s("PRT-1").build(), "version" to AttributeValue.builder().n("2").build()))
                .updateExpression("SET is_synced_with_milvus = :val, milvus_ids = :ids")
                .conditionExpression("attribute_exists($PART_ID_KEY)")
                .expressionAttributeValues(
                    mapOf(
                        ":val" to AttributeValue.builder().bool(true).build(),
                        ":ids" to AttributeValue.builder().l(AttributeValue.builder().s("PRT-1_0").build()).build(),
                    )
                )
        }
        val fresh = PartRepository(DynamoDbLocal.client, logger)

        assertEquals(false, fresh.get("PRT-1", 1, consistent = true)!!.syncedWithVectorDb)
        assertEquals(true, fresh.get("PRT-1", 2, consistent = true)!!.syncedWithVectorDb)
        assertEquals("two", fresh.get("PRT-1", 2, consistent = true)!!.text)
    }

    @Test
    fun `a customer's draft ids come from the versions index, by kind`() = runTest {
        versions.saveDraft(VersionedType.INSTRUCTION, "INS-1", "CU1", 0, "{}", expectedRev = null)
        versions.saveDraft(VersionedType.PART, "PRT-1", "CU1", 0, "{}", expectedRev = null)
        versions.saveDraft(VersionedType.INSTRUCTION, "INS-2", "CU2", 0, "{}", expectedRev = null)
        versions.putVersionIfAbsent(VersionedType.INSTRUCTION, "INS-3", VersionRow(1, "CU1", "CU1", "t", "CREATED", snapshot = "{}"))

        assertEquals(listOf("INS-1"), versions.draftIdsOf("CU1", VersionedType.INSTRUCTION))
        assertEquals(listOf("PRT-1"), versions.draftIdsOf("CU1", VersionedType.PART))
        assertEquals(listOf("INS-2"), versions.draftIdsOf("CU2", VersionedType.INSTRUCTION))
    }

    @Test
    fun `the followers index reads by part and empties by part and by instruction`() = runTest {
        follow("PRT-1", "INS-1")
        follow("PRT-1", "INS-2", PartFollowerRepository.MODE_PINNED)
        follow("PRT-2", "INS-1")

        assertEquals(listOf("INS-1" to "latest", "INS-2" to "pinned"), followers.followersOf("PRT-1").map { it.instructionId to it.mode })
        assertEquals(2, followers.deleteForInstruction("INS-1"))
        assertEquals(listOf("INS-2"), followers.followersOf("PRT-1").map { it.instructionId })
        assertEquals(emptyList(), followers.followersOf("PRT-2"))
        assertEquals(1, followers.deleteForPart("PRT-1"))
        assertEquals(emptyList(), followers.followersOf("PRT-1"))
    }

    @Test
    fun `the account purge finds a customer's parts and deletes each with its shares and followers rows`() = runTest {
        versions.transact(
            listOf(parts.versionPut(Part("PRT-1", "CU1", "Citations", "one", 1)), parts.versionPut(Part("PRT-2", "CU2", "Other", "x", 1))),
            "seed",
        )
        shares.shareEntityWithCustomer("PRT-1", "PUBLIC", "CU1", ShareRole.VIEW)
        follow("PRT-1", "INS-9")
        follow("PRT-2", "INS-1")

        assertEquals(setOf("PRT-1"), purge.partIdsByCreator("CU1"))
        purge.deletePart("PRT-1")
        purge.deletePartFollowersOfInstruction("INS-1")

        assertNull(parts.getLatestVersion("PRT-1", consistent = true))
        assertEquals(emptyList(), shares.getSharesForEntity("PRT-1"))
        assertEquals(emptyList(), followers.followersOf("PRT-1"))
        assertEquals(emptyList(), followers.followersOf("PRT-2"))
        assertEquals(1, parts.getLatestVersion("PRT-2", consistent = true))
    }

    @Test
    fun `the index writes of a commit place, pin and drop parts, and the marks keep to their versions`() = runTest {
        val follow = PartBlock("PRT-1", null)
        assertTrue(versions.transact(followers.changes("INS-1", emptyList(), listOf(follow, PartBlock("PRT-2", 3)), "2026-12-20T00:00:00Z"), "place"))
        val placed = followers.followersOf("PRT-1").single()
        assertEquals(Triple("latest", null, "2026-12-20T00:00:00Z"), Triple(placed.mode, placed.pinnedVersion, placed.createdAt))
        assertEquals(setOf("PRT-1", "PRT-2"), followers.partsOf("INS-1").map { it.partId }.toSet())

        assertTrue(versions.transact(followers.changes("INS-1", listOf(follow, PartBlock("PRT-2", 3)), listOf(PartBlock("PRT-1", 2)), "2026-12-21T00:00:00Z"), "pin"))
        val pinned = followers.followersOf("PRT-1").single()
        assertEquals(Triple("pinned", 2, "2026-12-20T00:00:00Z"), Triple(pinned.mode, pinned.pinnedVersion, pinned.createdAt))
        assertEquals(emptyList(), followers.followersOf("PRT-2"))

        assertTrue(followers.markPending("PRT-1", "INS-1", 5, "CU1"))
        assertFalse(followers.markPending("PRT-1", "INS-1", 4, "CU1"))
        assertFalse(followers.markPending("PRT-9", "INS-1", 1, "CU1"))
        assertTrue(followers.markFailed("PRT-1", "INS-1", "CONTENT_BLOCKED"))
        assertEquals(Triple(5, "CU1", "CONTENT_BLOCKED"), followers.followersOf("PRT-1").single().let { Triple(it.pendingRender, it.pendingBy, it.failedCode) })
        assertFalse(followers.clearPending("PRT-1", "INS-1", 4))
        assertTrue(followers.clearPending("PRT-1", "INS-1", 5))
        assertEquals(Triple(null, null, null), followers.followersOf("PRT-1").single().let { Triple(it.pendingRender, it.pendingBy, it.failedCode) })

        assertTrue(versions.transact(followers.changes("INS-1", listOf(PartBlock("PRT-1", 2)), emptyList(), "2026-12-22T00:00:00Z"), "drop"))
        assertEquals(emptyList(), followers.partsOf("INS-1"))
    }

    @Test
    fun `the pending index holds the marks a sweep may finish, and a claim is taken once`() = runTest {
        assertTrue(versions.transact(followers.changes("INS-1", emptyList(), listOf(PartBlock("PRT-1", null), PartBlock("PRT-2", null)), "t0"), "place"))
        assertTrue(followers.markPending("PRT-1", "INS-1", 2, "CU1", "2026-12-23T00:00:00Z"))
        assertTrue(followers.markPending("PRT-2", "INS-1", 4, "CU1", "2026-12-23T00:00:30Z"))
        assertTrue(followers.markFailed("PRT-2", "INS-1", "CONTENT_BLOCKED"))

        val due = followers.pendingBefore("2026-12-23T00:01:00Z", 10)
        assertEquals(listOf(Triple("PRT-1", 2, "CU1")), due.map { Triple(it.partId, it.pendingRender, it.pendingBy) })
        assertEquals(emptyList(), followers.pendingBefore("2026-12-22T23:59:00Z", 10))

        assertTrue(followers.claimPending("PRT-1", "INS-1", "2026-12-23T00:00:00Z", "2026-12-23T00:02:00Z"))
        assertFalse(followers.claimPending("PRT-1", "INS-1", "2026-12-23T00:00:00Z", "2026-12-23T00:02:00Z"))
        assertEquals(emptyList(), followers.pendingBefore("2026-12-23T00:01:00Z", 10))
        assertTrue(followers.clearPending("PRT-1", "INS-1", 2))
        assertEquals(emptyList(), followers.pendingBefore("2026-12-24T00:00:00Z", 10))
    }

    @Test
    fun `a second commit of the same instruction version is refused by its condition`() = runTest {
        val repo = com.genflowly.repository.InstructionRepository(DynamoDbLocal.client, logger)
        val v2 = com.genflowly.models.Instruction("INS-1", "CU1", "Analyst", "re-rendered", version = 2)

        assertTrue(versions.transact(listOf(repo.instructionPut(v2)), "first re-render"))
        assertFalse(versions.transact(listOf(repo.instructionPut(v2.copy(instructions = "again"))), "second re-render"))
    }
}
