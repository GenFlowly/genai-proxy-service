package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.ConflictException
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.CreateSystemApiKeyRequest
import com.genflowly.models.RetireSystemApiKeyRequest
import com.genflowly.models.RotateSystemApiKeyRequest
import com.genflowly.models.SystemApiKeyPatch
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.KeyContext
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.ClusterCheck
import com.genflowly.providers.VectorDbEndpoints
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * VECTOR_DB rows, platform Zilliz clusters, on the key store: checked
 * against the cluster before they're stored, their endpoint kept as secret
 * as their token, the token rotated in place, and retirement refused while
 * customers or rows are on the cluster.
 */
class PlatformVectorDbClusterTest {

    private val table = FakeSystemKeyTable()
    private val kms = mockk<KMSProvider>()
    private val retrieval = mockk<RetrievalServerClient>()
    private val versions = mockk<CacheVersionService>(relaxed = true)
    private val clock = Clock.fixed(Instant.parse("2026-12-16T10:00:00Z"), ZoneOffset.UTC)
    private val pool = PlatformKeyPool(table.repository, AppScope(), versions, clock)
    private var nextId = 0

    /** Per token: what the cluster answers. Collections per endpoint; rows per collection. */
    private val acceptedTokens = mutableSetOf("zt-good-0001", "zt-good-0002", "zt-next-0003")
    private var reachable = true
    private val collections = mutableMapOf("https://in03-aaa.serverless.gcp-us-west1.cloud.zilliz.com" to listOf("notes_m", "memory_m"))
    private val rows = mutableMapOf("notes_m" to 0L, "memory_m" to 0L)
    private val calls = mutableListOf<String>()

    /**
     * The retrieval server's cluster check, on the fake table: it reads the
     * row by id, "decrypts" its token (the staged one for a rotation) and
     * endpoint, and answers as the cluster would. The proxy only names the
     * row (UA-508).
     */
    private fun fakeClusterCheck(keyId: String, staged: Boolean, countRows: Boolean, uniqueEndpoint: Boolean): ClusterCheck {
        val row = table.rows.getValue(keyId)
        calls += "check $keyId staged=$staged rows=$countRows unique=$uniqueEndpoint"
        if (uniqueEndpoint) {
            table.rows.values.firstOrNull {
                it.keyId != keyId && it.kind == SystemKeyKind.VECTOR_DB && it.status != SystemKeyStatus.RETIRED &&
                    it.encryptedEndpoint == row.encryptedEndpoint
            }?.let { return ClusterCheck(ClusterCheck.Outcome.DUPLICATE, duplicateOf = it.keyId) }
        }
        val token = checkNotNull(if (staged) row.stagedEncryptedKey else row.encryptedKey).removePrefix("cipher:")
        val names = collections[checkNotNull(row.encryptedEndpoint).removePrefix("cipher:")].orEmpty()
        return when {
            !reachable -> ClusterCheck(ClusterCheck.Outcome.UNAVAILABLE, reason = "HTTP 503")
            token !in acceptedTokens -> ClusterCheck(ClusterCheck.Outcome.REJECTED, reason = "HTTP 401")
            else -> ClusterCheck(ClusterCheck.Outcome.OK, names, rows = if (countRows) names.sumOf { rows[it] ?: 0L } else null)
        }
    }

    private val service = SystemApiKeyService(
        kms, table.repository, pool, retrieval, versions, clock,
        newKeyId = { "SAK%024x".format(++nextId) },
        vectorDbEndpoints = VectorDbEndpoints(),
    )

    private val endpoint = "https://in03-aaa.serverless.gcp-us-west1.cloud.zilliz.com"

    init {
        coEvery { kms.encrypt(any(), any()) } answers { "cipher:" + firstArg<String>() }
        coEvery { retrieval.checkVectorDbCluster(any(), any(), any(), any()) } answers {
            fakeClusterCheck(arg(0), arg(1), arg(2), arg(3))
        }
        runBlocking { pool.refresh() }
    }

    private suspend fun add(
        token: String = "zt-good-0001",
        at: String? = endpoint,
        tier: String = "FREE",
        vendor: String = "zilliz",
        lockedModel: String? = null,
    ) = service.create(CreateSystemApiKeyRequest("VECTOR_DB", vendor, token, null, tier, lockedModel, at), "CU-ADMIN")

    private fun code(block: suspend () -> Unit): String = try {
        runBlocking { block() }
        "none"
    } catch (e: InvalidInputException) {
        e.serverMessage.name
    } catch (e: ConflictException) {
        e.serverMessage.name
    }

    @Test
    fun `a cluster that accepts its token is stored with its endpoint and token encrypted`() = runTest {
        val view = add(at = "https://IN03-aaa.serverless.gcp-us-west1.cloud.zilliz.com/")

        val row = table.rows.getValue(view.keyId)
        assertEquals("cipher:$endpoint", row.encryptedEndpoint)
        assertEquals("cipher:zt-good-0001", row.encryptedKey)
        // Both secrets are bound to the cluster's row (UA-510).
        coVerify { kms.encrypt("zt-good-0001", KeyContext.platformKey(view.keyId)) }
        coVerify { kms.encrypt(endpoint, KeyContext.platformKey(view.keyId)) }
        assertEquals(SystemKeyKind.VECTOR_DB, view.kind)
        assertEquals("zilliz", view.aiVendor)
        assertEquals(SystemKeyStatus.ACTIVE, view.status)
        assertEquals("0001", view.keyLast4)
        assertEquals("zilliz-free-01", view.label)
        assertEquals("in03-a…cloud.zilliz.com", view.endpointHint)
        assertEquals(0L, view.assignedCustomers)
        assertEquals(2L, view.collectionCount)
        val shown = view.toString()
        assertFalse("in03-aaa" in shown, shown)
        assertFalse("zt-good" in shown, shown)
        assertFalse("in03-aaa" in CreateSystemApiKeyRequest("VECTOR_DB", "zilliz", "zt", endpoint = endpoint).toString())
        coVerify { versions.bumpSystem(any()) }
    }

    @Test
    fun `endpoints that aren't Zilliz https hosts, and second rows for one cluster, are refused`() = runTest {
        assertEquals("ADMIN_VECTOR_DB_ENDPOINT_INVALID", code { add(at = null) })
        assertEquals("ADMIN_VECTOR_DB_ENDPOINT_INVALID", code { add(at = "http://in03-aaa.cloud.zilliz.com") })
        assertEquals("ADMIN_VECTOR_DB_ENDPOINT_INVALID", code { add(at = "https://169.254.169.254") })
        assertEquals("ADMIN_AI_VENDOR_UNKNOWN", code { add(vendor = "pinecone") })
        assertEquals("ADMIN_KEY_MODEL_UNKNOWN", code { add(lockedModel = "voyage-4-large") })
        assertTrue(calls.isEmpty())
        assertTrue(table.rows.isEmpty())

        val first = add()
        assertEquals("ADMIN_VECTOR_DB_ENDPOINT_EXISTS", code { add(token = "zt-good-0002") })
        assertEquals(listOf(first.keyId), table.rows.keys.toList())
    }

    @Test
    fun `a refused token or an unreachable cluster stores nothing`() = runTest {
        val refused = assertFailsWith<SystemKeyRejectedException> { add(token = "zt-bad-00000") }
        assertEquals("zilliz", refused.vendor)
        assertEquals("HTTP 401", refused.detail)
        reachable = false
        assertFailsWith<KeyValidationUnavailableException> { add() }
        assertTrue(table.rows.isEmpty())
    }

    @Test
    fun `rotating replaces the token on the same row and keeps its customers`() = runTest {
        val keyId = add().keyId
        table.rows[keyId] = table.rows.getValue(keyId).copy(assignedCustomers = 4, status = SystemKeyStatus.INVALID)
        acceptedTokens.remove("zt-good-0001")

        val rotated = service.rotate(keyId, RotateSystemApiKeyRequest("zt-next-0003", graceDays = 3), "CU-ADMIN")

        coVerify { kms.encrypt("zt-next-0003", KeyContext.platformKey(keyId)) }
        assertEquals(keyId, rotated.key.keyId)
        assertEquals(keyId, rotated.previous.keyId)
        assertEquals("0003", rotated.key.keyLast4)
        assertEquals("0001", rotated.previous.keyLast4)
        assertEquals(SystemKeyStatus.ACTIVE, rotated.key.status)
        assertEquals(4L, rotated.key.assignedCustomers)
        val row = table.rows.getValue(keyId)
        assertEquals("cipher:zt-next-0003", row.encryptedKey)
        assertEquals("cipher:$endpoint", row.encryptedEndpoint)
        assertEquals(1, table.rows.size)

        assertFailsWith<SystemKeyRejectedException> {
            service.rotate(keyId, RotateSystemApiKeyRequest("zt-bad-00000"), "CU-ADMIN")
        }
        assertEquals("cipher:zt-next-0003", table.rows.getValue(keyId).encryptedKey)
    }

    @Test
    fun `validation marks a refused cluster INVALID and brings it back when it answers`() = runTest {
        val keyId = add().keyId
        acceptedTokens.remove("zt-good-0001")
        val refused = service.validate(keyId, "CU-ADMIN")
        assertFalse(refused.valid)
        assertEquals(SystemKeyStatus.INVALID, refused.key.status)
        assertEquals("HTTP 401", refused.detail)

        acceptedTokens.add("zt-good-0001")
        collections[endpoint] = listOf("notes_m", "memory_m", "conversation_m")
        val accepted = service.validate(keyId, "CU-ADMIN")
        assertTrue(accepted.valid)
        assertEquals(SystemKeyStatus.ACTIVE, accepted.key.status)
        assertEquals(3L, accepted.key.collectionCount)
        assertNull(accepted.key.invalidReason)

        reachable = false
        assertFailsWith<KeyValidationUnavailableException> { service.validate(keyId, "CU-ADMIN") }
        assertEquals(SystemKeyStatus.ACTIVE, table.rows.getValue(keyId).status)
    }

    @Test
    fun `a cluster with customers or rows is never retired`() = runTest {
        val keyId = add().keyId
        table.rows[keyId] = table.rows.getValue(keyId).copy(assignedCustomers = 2)
        assertEquals("ADMIN_VECTOR_DB_CLUSTER_IN_USE", code { service.retire(keyId, RetireSystemApiKeyRequest(now = true), "CU-ADMIN") })

        table.rows[keyId] = table.rows.getValue(keyId).copy(assignedCustomers = 0)
        rows["memory_m"] = 12
        assertEquals("ADMIN_VECTOR_DB_CLUSTER_NOT_EMPTY", code { service.retire(keyId, RetireSystemApiKeyRequest(now = true), "CU-ADMIN") })

        reachable = false
        table.rows[keyId] = table.rows.getValue(keyId).copy(rowCount = null)
        assertEquals("ADMIN_VECTOR_DB_CLUSTER_UNCHECKED", code { service.retire(keyId, RetireSystemApiKeyRequest(now = true), "CU-ADMIN") })
        table.rows[keyId] = table.rows.getValue(keyId).copy(rowCount = 5)
        assertEquals("ADMIN_VECTOR_DB_CLUSTER_NOT_EMPTY", code { service.retire(keyId, RetireSystemApiKeyRequest(now = true), "CU-ADMIN") })
        assertEquals(SystemKeyStatus.ACTIVE, table.rows.getValue(keyId).status)

        table.rows[keyId] = table.rows.getValue(keyId).copy(rowCount = 0)
        assertEquals(SystemKeyStatus.RETIRED, service.retire(keyId, RetireSystemApiKeyRequest(now = true), "CU-ADMIN").status)
    }

    @Test
    fun `an empty cluster retires, unless a customer was assigned in between`() = runTest {
        val keyId = add().keyId
        coEvery { table.repository.transition(keyId, any(), any()) } answers {
            table.rows[keyId] = table.rows.getValue(keyId).copy(assignedCustomers = 1)
            table.applyTransition(keyId, thirdArg())
        }
        assertEquals("ADMIN_VECTOR_DB_CLUSTER_IN_USE", code { service.retire(keyId, RetireSystemApiKeyRequest(), "CU-ADMIN") })
        assertEquals(SystemKeyStatus.ACTIVE, table.rows.getValue(keyId).status)

        coEvery { table.repository.transition(keyId, any(), any()) } answers { table.applyTransition(keyId, thirdArg()) }
        table.rows[keyId] = table.rows.getValue(keyId).copy(assignedCustomers = 0)
        assertEquals(SystemKeyStatus.RETIRING, service.retire(keyId, RetireSystemApiKeyRequest(), "CU-ADMIN").status)
    }

    @Test
    fun `standby parks a cluster and the list shows its capacity and customers`() = runTest {
        val keyId = add(tier = "PAID").keyId
        table.rows[keyId] = table.rows.getValue(keyId).copy(assignedCustomers = 3, rowCount = 120, capacityCheckedAt = "2026-12-16T03:00:00Z")
        pool.refresh()
        val parked = service.patch(keyId, SystemApiKeyPatch(status = "STANDBY"), "CU-ADMIN")
        assertEquals(SystemKeyStatus.STANDBY, parked.status)

        val listed = service.listKeys(SystemKeyKind.VECTOR_DB).kinds.single().vendors.single().keys.single()
        assertEquals(3L, listed.assignedCustomers)
        assertEquals(120L, listed.rowCount)
        assertEquals("2026-12-16T03:00:00Z", listed.capacityCheckedAt)
        assertEquals(SystemKeyTier.PAID, listed.tier)
        assertFalse("in03-aaa" in listed.toString())
    }

    @Test
    fun `without the endpoint rule clusters are refused as before`() = runTest {
        val bare = SystemApiKeyService(kms, table.repository, pool, retrieval, versions, clock)
        assertEquals("UNSUPPORTED_KIND", code {
            bare.create(CreateSystemApiKeyRequest("VECTOR_DB", "zilliz", "zt-good-0001", endpoint = endpoint), "CU-ADMIN")
        })
    }
}
