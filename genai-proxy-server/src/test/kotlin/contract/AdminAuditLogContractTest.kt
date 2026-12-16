package com.genflowly.contract

import com.genflowly.DynamoDBConstants.ADMIN_AUDIT_LOG_TABLE
import com.genflowly.DynamoDBConstants.ADMIN_AUDIT_LOG_TARGET_INDEX
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.TimeToLiveStatus
import java.time.Instant
import java.time.temporal.ChronoUnit
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * AdminAuditLog's key schema, targetIndex and TTL on DynamoDB Local, with raw
 * queries in the shape the audit read endpoint uses: by admin on the table,
 * by target on the index, each over a time window.
 */
@Tag("contract")
class AdminAuditLogContractTest {

    private val ddb = DynamoDbLocal.client

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(ADMIN_AUDIT_LOG_TABLE)
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun putRow(admin: String, target: String, ts: String, requestId: String) {
        val expiresAt = Instant.parse(ts).plus(400, ChronoUnit.DAYS).epochSecond
        ddb.putItem {
            it.tableName(ADMIN_AUDIT_LOG_TABLE).item(
                mapOf(
                    "adminCustomerId" to s(admin),
                    "sk" to s("$ts#$requestId"),
                    "ts" to s(ts),
                    "requestId" to s(requestId),
                    "targetId" to s(target),
                    "route" to s("PATCH /api/v1/admin/system-api-keys/{keyId}"),
                    "status" to AttributeValue.builder().n("200").build(),
                    "expiresAt" to AttributeValue.builder().n(expiresAt.toString()).build(),
                )
            )
        }
    }

    private fun seed() {
        putRow("CU-admin-1", "key-0001", "2026-01-31T23:59:59Z", "req-1")
        putRow("CU-admin-1", "key-0002", "2026-02-01T00:00:00Z", "req-2")
        putRow("CU-admin-1", "key-0001", "2026-02-15T10:00:00Z", "req-3")
        putRow("CU-admin-2", "key-0001", "2026-02-20T10:00:00Z", "req-4")
        putRow("CU-admin-1", "key-0001", "2026-03-01T00:00:00Z", "req-5")
    }

    @Test
    fun `one admin's changes in a window are one key condition, newest first`() {
        seed()

        val rows = ddb.query {
            it.tableName(ADMIN_AUDIT_LOG_TABLE)
                .keyConditionExpression("adminCustomerId = :admin AND sk BETWEEN :from AND :to")
                .expressionAttributeValues(
                    mapOf(":admin" to s("CU-admin-1"), ":from" to s("2026-02-01"), ":to" to s("2026-02-28~"))
                )
                .scanIndexForward(false)
        }.items()

        assertEquals(listOf("req-3", "req-2"), rows.map { it.getValue("requestId").s() })
    }

    @Test
    fun `targetIndex returns every admin's changes to a target in a window`() {
        seed()

        val rows = ddb.query {
            it.tableName(ADMIN_AUDIT_LOG_TABLE)
                .indexName(ADMIN_AUDIT_LOG_TARGET_INDEX)
                .keyConditionExpression("targetId = :target AND ts BETWEEN :from AND :to")
                .expressionAttributeValues(
                    mapOf(":target" to s("key-0001"), ":from" to s("2026-01-31T00:00:00Z"), ":to" to s("2026-02-28T23:59:59Z"))
                )
                .scanIndexForward(false)
        }.items()

        assertEquals(listOf("req-4", "req-3", "req-1"), rows.map { it.getValue("requestId").s() })
        assertEquals(listOf("CU-admin-2", "CU-admin-1", "CU-admin-1"), rows.map { it.getValue("adminCustomerId").s() })
    }

    @Test
    fun `rows expire through the expiresAt TTL`() {
        val ttl = ddb.describeTimeToLive { it.tableName(ADMIN_AUDIT_LOG_TABLE) }.timeToLiveDescription()

        assertEquals("expiresAt", ttl.attributeName())
        assertEquals(TimeToLiveStatus.ENABLED, ttl.timeToLiveStatus())
    }
}
