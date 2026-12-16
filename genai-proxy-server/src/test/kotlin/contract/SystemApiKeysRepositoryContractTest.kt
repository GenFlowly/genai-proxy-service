package com.genflowly.contract

import com.genflowly.DynamoDBConstants.SYSTEM_API_KEYS_KIND_INDEX
import com.genflowly.DynamoDBConstants.SYSTEM_API_KEYS_TABLE
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.repository.SystemApiKeysRepository
import com.genflowly.repository.SystemKeyTransition
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** [SystemApiKeysRepository] against SystemApiKeys and its kindIndex on DynamoDB Local. */
@Tag("contract")
class SystemApiKeysRepositoryContractTest {

    private val ddb = DynamoDbLocal.client
    private val repository = SystemApiKeysRepository(ddb)

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(SYSTEM_API_KEYS_TABLE)
    }

    private fun row(
        keyId: String,
        kind: SystemKeyKind = SystemKeyKind.LLM,
        vendor: String = "openai",
        status: SystemKeyStatus = SystemKeyStatus.ACTIVE,
        tier: SystemKeyTier = SystemKeyTier.ANY,
        lockedModel: String? = null,
    ) = SystemApiKey(
        keyId = keyId, kind = kind, aiVendor = vendor, label = "$vendor-01", keyLast4 = "abcd",
        encryptedKey = "cipher-$keyId", tier = tier, status = status, lockedModel = lockedModel,
        createdAt = "2026-12-01T00:00:00Z", createdBy = "CU-ADMIN", updatedAt = "2026-12-01T00:00:00Z", updatedBy = "CU-ADMIN",
    )

    private fun indexSortKeys(kind: String): List<String> = ddb.query {
        it.tableName(SYSTEM_API_KEYS_TABLE).indexName(SYSTEM_API_KEYS_KIND_INDEX)
            .keyConditionExpression("kind = :k")
            .expressionAttributeValues(mapOf(":k" to AttributeValue.builder().s(kind).build()))
    }.items().map { it.getValue("kindSort").s() }

    @Test
    fun `a row round-trips through put, get and the kind query`() = runTest {
        val stored = row("SAK000000000001", tier = SystemKeyTier.FREE, lockedModel = "gpt-5-mini")
        assertTrue(repository.putIfAbsent(stored))
        repository.putIfAbsent(row("SAK000000000002", kind = SystemKeyKind.EMBEDDING, vendor = "voyage"))

        assertEquals(stored, repository.get(stored.keyId))
        assertEquals(listOf(stored), repository.queryKind(SystemKeyKind.LLM))
        assertEquals(listOf("SAK000000000002"), repository.queryKind(SystemKeyKind.EMBEDDING).map { it.keyId })
        assertEquals(emptyList(), repository.queryKind(SystemKeyKind.VECTOR_DB))
        assertEquals(listOf("openai#ACTIVE#SAK000000000001"), indexSortKeys("LLM"))
    }

    @Test
    fun `a second put of the same keyId writes nothing`() = runTest {
        assertTrue(repository.putIfAbsent(row("SAK000000000001")))
        assertFalse(repository.putIfAbsent(row("SAK000000000001", status = SystemKeyStatus.INVALID)))
        assertEquals(SystemKeyStatus.ACTIVE, repository.get("SAK000000000001")?.status)
    }

    @Test
    fun `a transition moves the status, rewrites kindSort and sets and removes attributes`() = runTest {
        repository.putIfAbsent(row("SAK000000000001", lockedModel = "gpt-5"))

        val updated = repository.transition(
            "SAK000000000001", "openai",
            SystemKeyTransition(
                from = setOf(SystemKeyStatus.ACTIVE, SystemKeyStatus.RETIRING),
                to = SystemKeyStatus.STANDBY,
                set = mapOf(SystemApiKeysRepository.LABEL to "openai-spare", SystemApiKeysRepository.UPDATED_BY to "CU-2"),
                remove = setOf(SystemApiKeysRepository.LOCKED_MODEL),
            ),
        )

        assertEquals(SystemKeyStatus.STANDBY, updated?.status)
        assertEquals("openai-spare", updated?.label)
        assertNull(updated?.lockedModel)
        assertEquals("CU-2", updated?.updatedBy)
        assertEquals(updated, repository.get("SAK000000000001"))
        assertEquals(listOf("openai#STANDBY#SAK000000000001"), indexSortKeys("LLM"))
    }

    @Test
    fun `a transition from a status the row is not in, or on a missing row, writes nothing`() = runTest {
        repository.putIfAbsent(row("SAK000000000001", status = SystemKeyStatus.RETIRED))
        val toActive = SystemKeyTransition(from = setOf(SystemKeyStatus.STANDBY), to = SystemKeyStatus.ACTIVE)

        assertNull(repository.transition("SAK000000000001", "openai", toActive))
        assertNull(repository.transition("SAK0000000000ff", "openai", toActive))
        assertEquals(SystemKeyStatus.RETIRED, repository.get("SAK000000000001")?.status)
        assertNull(repository.get("SAK0000000000ff"))
    }

    @Test
    fun `a rotation writes the new row and retires the old one together, or neither`() = runTest {
        repository.putIfAbsent(row("SAK000000000001"))
        val retiring = SystemKeyTransition(
            from = setOf(SystemKeyStatus.ACTIVE),
            to = SystemKeyStatus.RETIRING,
            set = mapOf(SystemApiKeysRepository.RETIRE_AT to "2026-12-23T00:00:00Z"),
        )

        assertTrue(repository.rotate(row("SAK000000000002"), "SAK000000000001", "openai", retiring))
        assertEquals(SystemKeyStatus.RETIRING, repository.get("SAK000000000001")?.status)
        assertEquals("2026-12-23T00:00:00Z", repository.get("SAK000000000001")?.retireAt)
        assertEquals(SystemKeyStatus.ACTIVE, repository.get("SAK000000000002")?.status)

        assertFalse(repository.rotate(row("SAK000000000003"), "SAK000000000001", "openai", retiring))
        assertNull(repository.get("SAK000000000003"))
        assertFalse(repository.rotate(row("SAK000000000002"), "SAK000000000002", "openai", retiring))
        assertEquals(
            listOf("openai#ACTIVE#SAK000000000002", "openai#RETIRING#SAK000000000001"),
            indexSortKeys("LLM")
        )
    }

    @Test
    fun `the sweep query finds RETIRING rows past their date and nothing else`() = runTest {
        repository.putIfAbsent(row("SAK000000000001", status = SystemKeyStatus.RETIRING).copy(retireAt = "2026-12-16T09:00:00Z"))
        repository.putIfAbsent(row("SAK000000000002", status = SystemKeyStatus.RETIRING).copy(retireAt = "2026-12-17T09:00:00Z"))
        repository.putIfAbsent(row("SAK000000000003", status = SystemKeyStatus.RETIRED).copy(retireAt = "2026-12-01T09:00:00Z"))
        repository.putIfAbsent(row("SAK000000000004", kind = SystemKeyKind.EMBEDDING, vendor = "voyage", status = SystemKeyStatus.RETIRING).copy(retireAt = "2026-12-10T00:00:00Z"))

        assertEquals(listOf("SAK000000000001" to "openai"), repository.queryRetiringDue(SystemKeyKind.LLM, "2026-12-16T10:00:00Z"))
        assertEquals(listOf("SAK000000000004" to "voyage"), repository.queryRetiringDue(SystemKeyKind.EMBEDDING, "2026-12-16T10:00:00Z"))
    }
}
