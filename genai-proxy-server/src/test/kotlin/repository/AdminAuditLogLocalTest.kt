package com.genflowly.repository

import com.genflowly.DynamoDBConstants.ADMIN_AUDIT_LOG_TABLE
import com.genflowly.DynamoDBConstants.ADMIN_AUDIT_LOG_TARGET_INDEX
import com.genflowly.models.api.AdminAuditEntry
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.BeforeEach
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeDefinition
import software.amazon.awssdk.services.dynamodb.model.BillingMode
import software.amazon.awssdk.services.dynamodb.model.GlobalSecondaryIndex
import software.amazon.awssdk.services.dynamodb.model.KeySchemaElement
import software.amazon.awssdk.services.dynamodb.model.KeyType
import software.amazon.awssdk.services.dynamodb.model.Projection
import software.amazon.awssdk.services.dynamodb.model.ProjectionType
import software.amazon.awssdk.services.dynamodb.model.ResourceNotFoundException
import software.amazon.awssdk.services.dynamodb.model.ScalarAttributeType
import java.net.URI
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * [AdminAuditLogRepository] against DynamoDB Local with the CDK key schema
 * (PK adminCustomerId, SK sk; targetIndex PK targetId, SK ts, ALL). Runs when
 * DYNAMODB_LOCAL_ENDPOINT is set, else skips:
 *   docker run -d -p 127.0.0.1:8000:8000 amazon/dynamodb-local
 */
class AdminAuditLogLocalTest {

    private val endpoint: String? = System.getenv("DYNAMODB_LOCAL_ENDPOINT")
    private lateinit var repository: AdminAuditLogRepository

    @BeforeEach
    fun setUp() {
        assumeTrue(!endpoint.isNullOrBlank(), "DYNAMODB_LOCAL_ENDPOINT is not set")
        val client = DynamoDbClient.builder()
            .endpointOverride(URI(endpoint!!))
            .region(Region.US_EAST_1)
            .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("local", "local")))
            .build()
        try {
            client.deleteTable { it.tableName(ADMIN_AUDIT_LOG_TABLE) }
        } catch (_: ResourceNotFoundException) {
        }
        fun attr(name: String) = AttributeDefinition.builder().attributeName(name).attributeType(ScalarAttributeType.S).build()
        fun key(name: String, type: KeyType) = KeySchemaElement.builder().attributeName(name).keyType(type).build()
        client.createTable { t ->
            t.tableName(ADMIN_AUDIT_LOG_TABLE).billingMode(BillingMode.PAY_PER_REQUEST)
                .attributeDefinitions(attr("adminCustomerId"), attr("sk"), attr("targetId"), attr("ts"))
                .keySchema(key("adminCustomerId", KeyType.HASH), key("sk", KeyType.RANGE))
                .globalSecondaryIndexes(
                    GlobalSecondaryIndex.builder().indexName(ADMIN_AUDIT_LOG_TARGET_INDEX)
                        .keySchema(key("targetId", KeyType.HASH), key("ts", KeyType.RANGE))
                        .projection(Projection.builder().projectionType(ProjectionType.ALL).build())
                        .build()
                )
        }
        repository = AdminAuditLogRepository(client)
    }

    private fun entry(admin: String, ts: String, requestId: String, target: String?) = AdminAuditEntry(
        adminCustomerId = admin, ts = ts, requestId = requestId, route = "/api/v1/admin/system-api-keys",
        method = "POST", targetId = target, bodySha256 = "ab", status = 200, outcome = "ok",
    )

    @Test
    fun `rows read back by admin and by target over a window, paged, newest first`() = runTest {
        val rows = listOf(
            entry("CU-A", "2026-11-30T23:59:59.999Z", "r1", "OPENAI"),
            entry("CU-A", "2026-12-01T00:00:00.000Z", "r2", "OPENAI"),
            entry("CU-A", "2026-12-15T23:59:59.999Z", "r3", null),
            entry("CU-B", "2026-12-10T10:00:00.000Z", "r4", "OPENAI"),
            entry("CU-A", "2026-12-16T00:00:00.000Z", "r5", "OPENAI"),
        )
        rows.forEach { repository.put(it, expiresAtEpochSeconds = 1_900_000_000) }

        val december = repository.queryByAdmin("CU-A", "2026-12-01T00:00:00.000Z", "2026-12-15T23:59:59.999Z", 50, null)
        assertEquals(listOf("r3", "r2"), december.entries.map { it.requestId })
        assertEquals(rows[2], december.entries[0])

        val first = repository.queryByTarget("OPENAI", "2026-12-01T00:00:00.000Z", null, 1, null)
        val second = repository.queryByTarget("OPENAI", "2026-12-01T00:00:00.000Z", null, 1, first.nextCursor)
        val third = repository.queryByTarget("OPENAI", "2026-12-01T00:00:00.000Z", null, 1, second.nextCursor)
        assertEquals(listOf("r5", "r4", "r2"), (first.entries + second.entries + third.entries).map { it.requestId })

        val byAdmin = repository.queryByTarget("OPENAI", null, null, 50, null, adminCustomerId = "CU-B")
        assertEquals(listOf("r4"), byAdmin.entries.map { it.requestId })
        assertNull(byAdmin.nextCursor)
    }
}
