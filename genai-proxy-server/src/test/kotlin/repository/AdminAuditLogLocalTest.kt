package com.genflowly.repository

import com.genflowly.DynamoDBConstants.ADMIN_AUDIT_LOG_TABLE
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.models.api.AdminAuditEntry
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * [AdminAuditLogRepository] against DynamoDB Local with the CDK key schema
 * (PK adminCustomerId, SK sk; targetIndex PK targetId, SK ts, ALL).
 */
@Tag("contract")
class AdminAuditLogLocalTest {

    private lateinit var repository: AdminAuditLogRepository

    @BeforeEach
    fun setUp() {
        DynamoDbLocal.recreate(ADMIN_AUDIT_LOG_TABLE)
        repository = AdminAuditLogRepository(DynamoDbLocal.client)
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
