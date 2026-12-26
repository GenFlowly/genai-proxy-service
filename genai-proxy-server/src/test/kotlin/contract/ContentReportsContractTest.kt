package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CONTENT_REPORTS_TABLE
import com.genflowly.models.api.ContentReportResponse
import com.genflowly.models.api.ReportReason
import com.genflowly.models.api.ReportResolution
import com.genflowly.models.api.ReportStatus
import com.genflowly.models.api.ReportedEntityType
import com.genflowly.repository.ContentReportRepository
import com.genflowly.repository.PurgeRepository
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant
import java.time.temporal.ChronoUnit
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * F-24 (UA-703) on DynamoDB Local: a report row carries its expiry (the
 * table's TTL attribute, from ddb-schema.json), resolving moves it, and the
 * deletion of the reported item removes its excerpt, title and details from
 * every report on it while the moderation record stays; reports on other
 * items are untouched.
 */
@Tag("contract")
class ContentReportsContractTest {
    private val ddb = DynamoDbLocal.client
    private val reports = ContentReportRepository(ddb)
    private val purge = PurgeRepository(ddb, KotlinLogging.logger("ContentReportsContractTest"))
    // DynamoDB Local removes a row once its TTL has passed, so the reports are filed now and expire later.
    private val filed = Instant.now().truncatedTo(ChronoUnit.SECONDS)
    private val expires = filed.plusSeconds(86400)

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CONTENT_REPORTS_TABLE)
    }

    private fun report(entityId: String, reporter: String) = ContentReportResponse(
        entityId = entityId, entityType = ReportedEntityType.CONVERSATION, messageId = "m1", title = "Diagnosis",
        ownerCustomerId = "CU-OWNER", reporterCustomerId = reporter, reason = ReportReason.HARASSMENT, details = "my words",
        contentSnapshot = "user: PHI excerpt", status = ReportStatus.OPEN, createdAt = filed.toString(),
    )

    private fun row(entityId: String, reporter: String): Map<String, AttributeValue> = ddb.getItem {
        it.tableName(CONTENT_REPORTS_TABLE).key(mapOf("entityId" to AttributeValue.builder().s(entityId).build(), "reporterCustomerId" to AttributeValue.builder().s(reporter).build()))
    }.item()

    @Test
    fun `a report expires when filed plus retention, and resolving moves the expiry`() = runTest {
        assertTrue(reports.createIfAbsent(report("conv-1", "CU-R1"), filed.plusSeconds(90L * 86400)))
        assertEquals((filed.epochSecond + 90L * 86400).toString(), row("conv-1", "CU-R1")[ContentReportRepository.EXPIRES_AT]?.n())

        val resolved = filed.plusSeconds(3600)
        assertTrue(reports.resolveIfOpen("conv-1", "CU-R1", ReportResolution.DISMISSED, null, "ADMIN", resolved.toString(), resolved.plusSeconds(90L * 86400)))
        assertEquals((resolved.epochSecond + 90L * 86400).toString(), row("conv-1", "CU-R1")[ContentReportRepository.EXPIRES_AT]?.n())
    }

    @Test
    fun `deleting the reported item removes its excerpt, title and details from every report on it, and no other`() = runTest {
        reports.createIfAbsent(report("conv-1", "CU-R1"), expires)
        reports.createIfAbsent(report("conv-1", "CU-R2"), expires)
        reports.createIfAbsent(report("conv-2", "CU-R1"), expires)

        assertEquals(2, purge.scrubReportsOn("conv-1"))

        for (reporter in listOf("CU-R1", "CU-R2")) {
            val scrubbed = reports.get("conv-1", reporter)!!
            assertEquals("", scrubbed.contentSnapshot)
            assertNull(scrubbed.title)
            assertNull(scrubbed.details)
            assertEquals(ReportReason.HARASSMENT to "CU-OWNER", scrubbed.reason to scrubbed.ownerCustomerId)
            assertEquals(ReportStatus.OPEN, scrubbed.status)
        }
        assertEquals("user: PHI excerpt", reports.get("conv-2", "CU-R1")!!.contentSnapshot)
        assertEquals(0, purge.scrubReportsOn("conv-none"))
    }

    @Test
    fun `a deleted account's reports lose what it wrote and its username, open or resolved, and no one else's do`() = runTest {
        reports.createIfAbsent(report("conv-1", "CU-GONE").copy(reporterUsername = "gone"), expires)
        reports.createIfAbsent(report("conv-2", "CU-GONE").copy(reporterUsername = "gone"), expires)
        reports.resolveIfOpen("conv-2", "CU-GONE", ReportResolution.DISMISSED, null, "ADMIN", filed.toString(), expires)
        reports.createIfAbsent(report("conv-1", "CU-STAYS").copy(reporterUsername = "stays"), expires)

        assertEquals(2, purge.scrubReportsBy("CU-GONE"))

        for (entity in listOf("conv-1", "conv-2")) {
            val scrubbed = reports.get(entity, "CU-GONE")!!
            assertNull(scrubbed.details)
            assertNull(scrubbed.reporterUsername)
            assertEquals(ReportReason.HARASSMENT, scrubbed.reason)
            assertEquals("user: PHI excerpt", scrubbed.contentSnapshot)
        }
        assertEquals(ReportStatus.RESOLVED, reports.get("conv-2", "CU-GONE")!!.status)
        val other = reports.get("conv-1", "CU-STAYS")!!
        assertEquals("my words" to "stays", other.details to other.reporterUsername)
        assertEquals(0, purge.scrubReportsBy("CU-NONE"))
    }

    @Test
    fun `deleting the reported item also removes the admin's note, which can quote it`() = runTest {
        reports.createIfAbsent(report("conv-1", "CU-R1"), expires)
        reports.resolveIfOpen("conv-1", "CU-R1", ReportResolution.DISMISSED, "it said: PHI excerpt", "ADMIN", filed.toString(), expires)

        purge.scrubReportsOn("conv-1")

        val scrubbed = reports.get("conv-1", "CU-R1")!!
        assertNull(scrubbed.resolutionNote)
        assertEquals(ReportResolution.DISMISSED, scrubbed.resolution)
    }

    @Test
    fun `a deleted account's reports about it lose its text, the admin's note and its username, and no one else's do`() = runTest {
        reports.createIfAbsent(report("conv-1", "CU-R1").copy(ownerUsername = "owner-name"), expires)
        reports.createIfAbsent(report("kept-ins", "CU-R2").copy(ownerUsername = "owner-name"), expires)
        reports.resolveIfOpen("kept-ins", "CU-R2", ReportResolution.RESOLVED, "quoted PHI excerpt", "ADMIN", filed.toString(), expires)
        reports.createIfAbsent(report("conv-9", "CU-R1").copy(ownerCustomerId = "CU-OTHER", ownerUsername = "other"), expires)

        assertEquals(2, purge.scrubReportsAbout("CU-OWNER"))

        for ((entity, reporter) in listOf("conv-1" to "CU-R1", "kept-ins" to "CU-R2")) {
            val scrubbed = reports.get(entity, reporter)!!
            assertEquals("", scrubbed.contentSnapshot)
            assertNull(scrubbed.ownerUsername)
            assertNull(scrubbed.resolutionNote)
            assertNull(scrubbed.title)
            assertEquals("CU-OWNER", scrubbed.ownerCustomerId)
        }
        val other = reports.get("conv-9", "CU-R1")!!
        assertEquals("other" to "user: PHI excerpt", other.ownerUsername to other.contentSnapshot)
    }
}
