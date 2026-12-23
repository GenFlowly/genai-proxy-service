package com.genflowly.contract

import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.models.Part
import com.genflowly.models.VersionedType
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.EntityVersionRepository.VersionRow
import com.genflowly.repository.PartRepository
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

/**
 * Parts on DynamoDB Local: versions read back latest first and by creator, a
 * version is written once, a part deletes whole, and a customer's drafts are
 * found by kind through the versions index.
 */
@Tag("contract")
class PartsContractTest {

    private val logger = KotlinLogging.logger("PartsContractTest")
    private val parts = PartRepository(DynamoDbLocal.client, logger)
    private val versions = EntityVersionRepository(DynamoDbLocal.client, logger)

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(PART_TABLE, ENTITY_VERSIONS_TABLE)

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
        assertEquals(setOf("PRT-1"), parts.listByCreator("CU1").map { it.id }.toSet())
        assertFalse(versions.transact(listOf(parts.versionPut(Part("PRT-1", "CU1", "Citations", "again", 2))), "rewrite v2"))
        assertEquals("two", parts.get("PRT-1", 2, consistent = true)!!.text)

        assertEquals(2, parts.delete("PRT-1"))
        assertNull(parts.getLatestVersion("PRT-1", consistent = true))
        assertEquals(1, parts.getLatestVersion("PRT-2", consistent = true))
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
}
