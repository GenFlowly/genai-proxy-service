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
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.ZillizRestClient
import com.genflowly.repository.SystemVendorApiKeysRepository
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.respondError
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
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
    private val pool = PlatformKeyPool(table.repository, kms, AppScope(), versions, clock)
    private var nextId = 0

    /** Per token: what the cluster answers. Collections per endpoint; rows per collection. */
    private val acceptedTokens = mutableSetOf("zt-good-0001", "zt-good-0002", "zt-next-0003")
    private var reachable = true
    private val collections = mutableMapOf("https://in03-aaa.serverless.gcp-us-west1.cloud.zilliz.com" to listOf("notes_m", "memory_m"))
    private val rows = mutableMapOf("notes_m" to 0L, "memory_m" to 0L)
    private val calls = mutableListOf<String>()

    private val zilliz = ZillizRestClient(
        HttpClient(MockEngine { request ->
            val base = "${request.url.protocol.name}://${request.url.host}"
            calls += "${request.url.encodedPath} $base"
            val token = request.headers[HttpHeaders.Authorization]?.removePrefix("Bearer ")
            when {
                !reachable -> respondError(HttpStatusCode.ServiceUnavailable)
                token !in acceptedTokens -> respondError(HttpStatusCode.Unauthorized)
                request.url.encodedPath.endsWith("/list") ->
                    respond(
                        """{"code":0,"data":[${collections[base].orEmpty().joinToString(",") { "\"$it\"" }}]}""",
                        HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "application/json"),
                    )
                else -> {
                    val name = Regex("\"collectionName\":\"([^\"]+)\"").find((request.body as TextContent).text)!!.groupValues[1]
                    respond("""{"code":0,"data":{"rowCount":${rows[name] ?: 0}}}""", HttpStatusCode.OK,
                        headersOf(HttpHeaders.ContentType, "application/json"))
                }
            }
        }) { followRedirects = false },
    )

    private val service = SystemApiKeyService(
        kms, table.repository, mockk<SystemVendorApiKeysRepository>(relaxed = true), pool, retrieval, versions, clock,
        newKeyId = { "SAK%024x".format(++nextId) },
        zilliz = zilliz,
    )

    private val endpoint = "https://in03-aaa.serverless.gcp-us-west1.cloud.zilliz.com"

    init {
        coEvery { kms.encrypt(any()) } answers { "cipher:" + firstArg<String>() }
        coEvery { kms.decrypt(any()) } answers { firstArg<String>().removePrefix("cipher:") }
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
    fun `without a Zilliz client clusters are refused as before`() = runTest {
        val bare = SystemApiKeyService(kms, table.repository, mockk(relaxed = true), pool, retrieval, versions, clock)
        assertEquals("UNSUPPORTED_KIND", code {
            bare.create(CreateSystemApiKeyRequest("VECTOR_DB", "zilliz", "zt-good-0001", endpoint = endpoint), "CU-ADMIN")
        })
    }
}
