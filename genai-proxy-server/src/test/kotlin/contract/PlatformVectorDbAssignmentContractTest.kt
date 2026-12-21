package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE
import com.genflowly.DynamoDBConstants.SYSTEM_API_KEYS_TABLE
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.PlatformVectorDbAssignmentRepository
import com.genflowly.repository.SystemApiKeysRepository
import com.genflowly.repository.SystemKeyTransition
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.Update
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The platform vector DB assignment on DynamoDB Local: the encoding
 * library's conditional assignment (the same TransactWriteItems as
 * `platform_vector_db._write_assignment`), racing itself and racing a
 * retirement, the proxy's release on account deletion, and the customer's
 * own vector DB config living beside an assignment on one row.
 */
@Tag("contract")
class PlatformVectorDbAssignmentContractTest {

    private val ddb = DynamoDbLocal.client
    private val keys = SystemApiKeysRepository(ddb)
    private val assignments = PlatformVectorDbAssignmentRepository(ddb)
    private val credentials = CustomerCredentialsRepository(ddb, KotlinLogging.logger {})

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_VECTOR_DB_CONFIG_TABLE, SYSTEM_API_KEYS_TABLE)
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Long) = AttributeValue.builder().n(value.toString()).build()

    private suspend fun cluster(keyId: String, status: SystemKeyStatus = SystemKeyStatus.ACTIVE) = keys.putIfAbsent(
        SystemApiKey(
            keyId = keyId, kind = SystemKeyKind.VECTOR_DB, aiVendor = "zilliz", label = "zilliz-free-01", keyLast4 = "abcd",
            encryptedKey = "cipher-token", tier = SystemKeyTier.FREE, status = status, encryptedEndpoint = "cipher-endpoint",
            endpointHint = "in03-a…cloud.zilliz.com", createdAt = "2026-12-16T00:00:00Z", updatedAt = "2026-12-16T00:00:00Z",
        )
    )

    /**
     * The encoding library's assignment write, as it sends it, tried again
     * on a transaction conflict as it does. True when it went through, false
     * when a condition failed.
     */
    private fun assign(customerId: String, clusterId: String): Boolean {
        repeat(20) {
            try {
                transactAssignment(customerId, clusterId)
                return true
            } catch (e: TransactionCanceledException) {
                if (e.cancellationReasons().none { it.code() == "TransactionConflict" }) return false
                Thread.sleep(5L * (it + 1))
            }
        }
        error("the assignment kept conflicting")
    }

    private fun transactAssignment(customerId: String, clusterId: String) {
        ddb.transactWriteItems { request ->
            request.transactItems(
                TransactWriteItem.builder().update(
                    Update.builder().tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
                        .key(mapOf("customerId" to s(customerId)))
                        .updateExpression("SET #cluster = :cluster, #tier = :tier, #at = :at")
                        .conditionExpression("attribute_not_exists(#cluster)")
                        .expressionAttributeNames(mapOf("#cluster" to "platformClusterId", "#tier" to "platformTier", "#at" to "platformAssignedAt"))
                        .expressionAttributeValues(mapOf(":cluster" to s(clusterId), ":tier" to s("FREE"), ":at" to s("2026-12-16T10:00:00Z")))
                        .build()
                ).build(),
                TransactWriteItem.builder().update(
                    Update.builder().tableName(SYSTEM_API_KEYS_TABLE)
                        .key(mapOf("keyId" to s(clusterId)))
                        .updateExpression("ADD #assigned :one")
                        .conditionExpression("attribute_exists(#keyId) AND #kind = :kind AND #status = :active")
                        .expressionAttributeNames(mapOf("#assigned" to "assignedCustomers", "#keyId" to "keyId", "#kind" to "kind", "#status" to "status"))
                        .expressionAttributeValues(mapOf(":one" to n(1), ":kind" to s("VECTOR_DB"), ":active" to s("ACTIVE")))
                        .build()
                ).build(),
            )
        }
    }

    @Test
    fun `customers racing their first assignment agree on one cluster, counted once`() = runTest {
        cluster("SAKcluster00000a")
        cluster("SAKcluster00000b")
        val pool = Executors.newFixedThreadPool(8)
        val start = CountDownLatch(1)
        val results = (0 until 8).map { i ->
            pool.submit(Callable {
                start.await()
                assign("CU1", if (i % 2 == 0) "SAKcluster00000a" else "SAKcluster00000b")
            })
        }
        start.countDown()
        val won = results.count { it.get() }
        pool.shutdown()

        assertEquals(1, won)
        val winner = assignments.clusterOf("CU1", consistent = true)!!
        assertEquals(1L, keys.get(winner)!!.assignedCustomers)
        val loser = if (winner == "SAKcluster00000a") "SAKcluster00000b" else "SAKcluster00000a"
        assertEquals(0L, keys.get(loser)!!.assignedCustomers)
        assertFalse(assign("CU1", winner))
        assertEquals(1L, keys.get(winner)!!.assignedCustomers)
    }

    @Test
    fun `only an ACTIVE cluster takes customers, and retiring one needs it empty`() = runTest {
        cluster("SAKcluster00000a", SystemKeyStatus.STANDBY)
        assertFalse(assign("CU1", "SAKcluster00000a"))
        assertNull(assignments.clusterOf("CU1", consistent = true))

        cluster("SAKcluster00000b")
        assertTrue(assign("CU1", "SAKcluster00000b"))
        val retire = SystemKeyTransition(
            from = setOf(SystemKeyStatus.ACTIVE), to = SystemKeyStatus.RETIRED, requireNoAssignedCustomers = true,
        )
        assertNull(keys.transition("SAKcluster00000b", "zilliz", retire))
        assertEquals(SystemKeyStatus.ACTIVE, keys.get("SAKcluster00000b")!!.status)

        assertEquals("SAKcluster00000b", assignments.release("CU1"))
        assertEquals(SystemKeyStatus.RETIRED, keys.transition("SAKcluster00000b", "zilliz", retire)!!.status)
        assertFalse(assign("CU2", "SAKcluster00000b"))
    }

    @Test
    fun `releasing gives the cluster the customer back, once`() = runTest {
        cluster("SAKcluster00000a")
        assign("CU1", "SAKcluster00000a")
        assign("CU2", "SAKcluster00000a")
        assertEquals(2L, keys.get("SAKcluster00000a")!!.assignedCustomers)

        assertEquals("SAKcluster00000a", assignments.release("CU1"))
        assertNull(assignments.release("CU1"))
        assertNull(assignments.clusterOf("CU1", consistent = true))
        assertEquals(1L, keys.get("SAKcluster00000a")!!.assignedCustomers)

        ddb.updateItem {
            it.tableName(SYSTEM_API_KEYS_TABLE).key(mapOf("keyId" to s("SAKcluster00000a")))
                .updateExpression("SET assignedCustomers = :zero").expressionAttributeValues(mapOf(":zero" to n(0)))
        }
        assertEquals("SAKcluster00000a", assignments.release("CU2"))
        assertNull(assignments.clusterOf("CU2", consistent = true))
        assertEquals(0L, keys.get("SAKcluster00000a")!!.assignedCustomers)
    }

    @Test
    fun `an assignment is not the customer's own vector DB, and their own one leaves it in place`() = runTest {
        cluster("SAKcluster00000a")
        assign("CU1", "SAKcluster00000a")
        assertFalse(credentials.hasVectorDBConfig("CU1"))
        assertTrue(credentials.getCustomerVectorDBConfigStatusList("CU1").isEmpty())
        assertFalse(credentials.deleteCustomerVectorDBConfig("CU1"))
        assertEquals("SAKcluster00000a", assignments.clusterOf("CU1", consistent = true))

        credentials.saveCustomerVectorDBConfig("CU1", "Zilliz", "cipher-own-endpoint", "cipher-own-token")
        assertTrue(credentials.hasVectorDBConfig("CU1"))
        assertEquals(1, credentials.getCustomerVectorDBConfigStatusList("CU1").size)
        assertEquals("SAKcluster00000a", assignments.clusterOf("CU1", consistent = true))

        assertTrue(credentials.deleteCustomerVectorDBConfig("CU1"))
        assertFalse(credentials.hasVectorDBConfig("CU1"))
        val row = ddb.getItem { it.tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE).key(mapOf("customerId" to s("CU1"))) }.item()
        assertEquals(setOf("customerId", "platformClusterId", "platformTier", "platformAssignedAt", "createdAt", "updatedAt"), row.keys)
    }

    @Test
    fun `a customer without an assignment loses the whole row with their own vector DB`() = runTest {
        credentials.saveCustomerVectorDBConfig("CU1", "Zilliz", "cipher-own-endpoint", "cipher-own-token")
        assertTrue(credentials.deleteCustomerVectorDBConfig("CU1"))
        assertTrue(ddb.getItem { it.tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE).key(mapOf("customerId" to s("CU1"))) }.item().isEmpty())
        assertFalse(credentials.deleteCustomerVectorDBConfig("CU1"))
    }
}
