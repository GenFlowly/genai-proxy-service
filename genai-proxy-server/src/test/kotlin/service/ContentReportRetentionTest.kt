package com.genflowly.service

import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.models.api.ContentReportResponse
import com.genflowly.models.api.CreateContentReportRequest
import com.genflowly.models.api.ReportAction
import com.genflowly.models.api.ReportReason
import com.genflowly.models.api.ReportResolution
import com.genflowly.models.api.ReportStatus
import com.genflowly.models.api.ReportedEntityType
import com.genflowly.models.api.ResolveContentReportRequest
import com.genflowly.providers.SnsNotifier
import com.genflowly.repository.ContentReportRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MessageHead
import com.genflowly.repository.CustomerProfileRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Duration
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * F-24 (UA-703): a report keeps a bounded excerpt of the reported message
 * and its ids, expires after the configured retention, and the support
 * email names ids and the admin panel's Reports page, never the content.
 */
class ContentReportRetentionTest {
    private val reports = mockk<ContentReportRepository>(relaxed = true)
    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true)
    private val sns = mockk<SnsNotifier>(relaxed = true)
    private val now = Instant.parse("2026-12-25T10:00:00Z")
    private val retention = Duration.ofDays(30)
    private val service = ContentReportService(
        reports, conversationService, conversations, mockk(relaxed = true), mockk(relaxed = true), profiles, mockk(relaxed = true),
        mockk(relaxed = true), sns, retention = retention, reportsPageUrl = "https://admin.example/reports",
    ) { now }

    private val owner = "CU-OWNER"
    private val reporter = "CU-REPORTER"
    private val conv = "conv-1"
    private val longText = "Patient history: " + "x".repeat(3000)

    private fun message(sequence: Int, role: String, text: String, id: String) = mockk<Message> {
        every { this@mockk.sequence } returns sequence
        every { this@mockk.role } returns role
        every { this@mockk.text } returns text
        every { messageId } returns id
    }

    @BeforeTest
    fun setUp() {
        coEvery { conversationService.getConversationRole(conv, reporter) } returns ShareRole.VIEW
        coEvery { conversations.getConversationById(conv, any()) } returns Conversation(conversationId = conv, customerId = owner, client = "web")
        coEvery { conversations.getConversationTitle(conv, owner) } returns "Diagnosis for J. Doe"
        coEvery { conversations.getConversationHead(owner, conv) } returns ConversationRepository.ConversationHead(null, emptyList(), listOf("m3"))
        coEvery { conversations.getNewestMessages(conv, listOf("m3")) } returns
            listOf(MessageHead("m1", 1, null, "user", owner, null, null, null, null), MessageHead("m3", 3, null, "user", owner, "m1", null, null, null))
        val stored = mapOf(
            "m1" to message(1, "user", "Earlier private question about medication", "m1"),
            "m2" to message(2, "assistant", longText, "m2"),
            "m3" to message(3, "user", "Latest message", "m3"),
        )
        coEvery { conversations.getMessage(conv, any()) } answers { stored[secondArg<String>()] }
        coEvery { profiles.getCustomerProfileByCustomerId(any()) } returns mapOf("username" to AttributeValue.builder().s("someone").build())
    }

    private fun request(messageId: String? = null) =
        CreateContentReportRequest(ReportedEntityType.CONVERSATION, conv, messageId = messageId, reason = ReportReason.HARASSMENT, details = "Contains my diagnosis")

    @Test
    fun `a report keeps only a bounded excerpt of the reported message`() = runTest {
        val saved = slot<ContentReportResponse>()
        coEvery { reports.createIfAbsent(capture(saved), any()) } returns true

        service.createReport(reporter, request(messageId = "m2"))

        val excerpt = saved.captured.contentSnapshot
        assertTrue(excerpt.length <= ContentReportService.MAX_EXCERPT_CHARS, "${excerpt.length} chars")
        assertTrue(excerpt.startsWith("assistant: Patient history: "))
        assertFalse("medication" in excerpt)
        assertFalse("Latest message" in excerpt)
    }

    @Test
    fun `without a message the latest one is the excerpt`() = runTest {
        val saved = slot<ContentReportResponse>()
        coEvery { reports.createIfAbsent(capture(saved), any()) } returns true

        service.createReport(reporter, request())

        assertEquals("user: Latest message", saved.captured.contentSnapshot)
    }

    @Test
    fun `a report expires the retention after it is filed, and again after it is resolved`() = runTest {
        coEvery { reports.createIfAbsent(any(), any()) } returns true
        service.createReport(reporter, request())
        coVerify { reports.createIfAbsent(any(), now.plus(retention)) }

        coEvery { reports.get(conv, reporter) } returns ContentReportResponse(
            entityId = conv, entityType = ReportedEntityType.CONVERSATION, reporterCustomerId = reporter, reason = ReportReason.SPAM,
            contentSnapshot = "s", status = ReportStatus.OPEN, createdAt = now.toString()
        )
        coEvery { reports.resolveIfOpen(any(), any(), any(), any(), any(), any(), any()) } returns true
        service.resolveReport("ADMIN", conv, reporter, ResolveContentReportRequest(ReportAction.DISMISS))
        coVerify { reports.resolveIfOpen(conv, reporter, ReportResolution.DISMISSED, null, "ADMIN", now.toString(), now.plus(retention)) }
    }

    @Test
    fun `the support email names ids and the Reports page, never the title, text, details or usernames`() = runTest {
        coEvery { reports.createIfAbsent(any(), any()) } returns true
        val body = slot<String>()
        coEvery { sns.notifySupport(any(), capture(body)) } returns Unit

        service.createReport(reporter, request(messageId = "m2"))

        val email = body.captured
        assertTrue(conv in email && owner in email && reporter in email && "m2" in email)
        assertTrue("https://admin.example/reports" in email)
        for (content in listOf("Diagnosis", "Patient history", "medication", "Contains my diagnosis", "someone")) {
            assertFalse(content in email, content)
        }
    }
}
