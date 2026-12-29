package com.genflowly.service

import com.genflowly.repository.SyncChangeRepository
import io.mockk.coVerifyOrder
import com.genflowly.models.Conversation
import com.genflowly.models.Instruction
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.models.api.ContentReportResponse
import com.genflowly.models.api.CreateContentReportRequest
import com.genflowly.models.api.InstructionResponse
import com.genflowly.models.api.ReportAction
import com.genflowly.models.api.ReportReason
import com.genflowly.models.api.ReportResolution
import com.genflowly.models.api.ReportStatus
import com.genflowly.models.api.ReportedEntityType
import com.genflowly.models.api.ResolveContentReportRequest
import com.genflowly.providers.SnsNotifier
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.ContentReportRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MessageHead
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.ShareRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import java.time.Instant
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.test.assertNull

class ContentReportServiceTest {
    private val reports = mockk<ContentReportRepository>(relaxed = true)
    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val instructionService = mockk<InstructionService>(relaxed = true)
    private val instructions = mockk<InstructionRepository>(relaxed = true)
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true)
    private val purge = mockk<PurgeRepository>(relaxed = true)
    private val sns = mockk<SnsNotifier>(relaxed = true)
    private val now = Instant.parse("2026-11-08T10:00:00Z")
    private val shares = mockk<ShareRepository>(relaxed = true)
    private val cacheVersions = mockk<CacheVersionService>(relaxed = true)
    private val service = ContentReportService(
        reports, conversationService, conversations, instructionService, instructions, profiles, purge, shares, sns, cacheVersions
    ) { now }

    private val owner = "CU-OWNER"
    private val reporter = "CU-REPORTER"
    private val conv = "conv-1"

    private fun message(sequence: Int, role: String, text: String, id: String = "m$sequence") =
        mockk<Message> {
            every { this@mockk.sequence } returns sequence
            every { this@mockk.role } returns role
            every { this@mockk.text } returns text
            every { messageId } returns id
        }

    private fun stubConversation(role: ShareRole?) {
        coEvery { conversationService.getConversationRole(conv, reporter) } returns role
        coEvery { conversations.getConversationById(conv, any()) } returns Conversation(conversationId = conv, customerId = owner, client = "web")
        coEvery { conversations.getConversationTitle(conv, owner) } returns "Launch"
        coEvery { conversations.getConversationHead(owner, conv) } returns ConversationRepository.ConversationHead(null, emptyList(), listOf("m2"))
        coEvery { conversations.getNewestMessages(conv, listOf("m2")) } returns
            listOf(MessageHead("m1", 1, null, "user", owner, null, null, null, null), MessageHead("m2", 2, null, "user", owner, "m1", null, null, null))
        coEvery { conversations.getMessage(conv, "m2") } returns message(2, "assistant", "hi there")
        coEvery { profiles.getCustomerProfileByCustomerId(owner) } returns mapOf("username" to AttributeValue.builder().s("mara").build())
        coEvery { profiles.getCustomerProfileByCustomerId(reporter) } returns mapOf("username" to AttributeValue.builder().s("devon").build())
    }

    private val request = CreateContentReportRequest(ReportedEntityType.CONVERSATION, conv, reason = ReportReason.HARASSMENT, details = "  rude  ")

    @Test
    fun `a recipient's report stores usernames and an excerpt and emails support`() = runTest {
        stubConversation(ShareRole.VIEW)
        val saved = slot<ContentReportResponse>()
        coEvery { reports.createIfAbsent(capture(saved), any()) } returns true

        assertTrue(service.createReport(reporter, request))

        with(saved.captured) {
            assertEquals("mara", ownerUsername)
            assertEquals("devon", reporterUsername)
            assertEquals("Launch", title)
            assertEquals("rude", details)
            assertEquals(ReportStatus.OPEN, status)
            assertEquals("assistant: hi there", contentSnapshot)
        }
        coVerify { sns.notifySupport(match { it.contains("conversation") && it.contains("harassment") }, any()) }
        coVerify(exactly = 1) { cacheVersions.bumpSystem(CacheVersionRepository.Resource.REPORTS) }
    }

    @Test
    fun `a second report keeps the first and sends no email`() = runTest {
        stubConversation(ShareRole.VIEW)
        coEvery { reports.createIfAbsent(any(), any()) } returns false

        assertFalse(service.createReport(reporter, request))

        coVerify(exactly = 0) { sns.notifySupport(any(), any()) }
        coVerify(exactly = 0) { cacheVersions.bumpSystem(any()) }
    }

    @Test
    fun `the owner and strangers can't report`() = runTest {
        stubConversation(ShareRole.OWNER)
        assertFailsWith<ReportNotAllowedException> { service.createReport(reporter, request) }
        stubConversation(null)
        assertFailsWith<ReportNotAllowedException> { service.createReport(reporter, request) }
        coVerify(exactly = 0) { reports.createIfAbsent(any(), any()) }
    }

    @Test
    fun `details over the limit are refused`() = runTest {
        stubConversation(ShareRole.VIEW)
        assertFailsWith<IllegalArgumentException> {
            service.createReport(reporter, request.copy(details = "x".repeat(1001)))
        }
    }

    @Test
    fun `a failed email doesn't lose the report`() = runTest {
        stubConversation(ShareRole.VIEW)
        coEvery { reports.createIfAbsent(any(), any()) } returns true
        coEvery { sns.notifySupport(any(), any()) } throws RuntimeException("sns down")

        assertTrue(service.createReport(reporter, request))
    }

    @Test
    fun `an instruction reports its name and text`() = runTest {
        val id = "INS-1"
        coEvery { instructions.getLatestInstructionVersion(id) } returns 2
        coEvery { instructionService.getInstructionVersion(reporter, id, 2) } returns
            InstructionResponse(id = id, version = 2, name = "n", instruction = "t", role = ShareRole.VIEW)
        coEvery { instructions.getInstruction(id, 2) } returns Instruction(id = id, creator = owner, name = "Persona", instructions = "Be rude")
        val saved = slot<ContentReportResponse>()
        coEvery { reports.createIfAbsent(capture(saved), any()) } returns true

        service.createReport(reporter, CreateContentReportRequest(ReportedEntityType.INSTRUCTION, id, reason = ReportReason.SPAM))

        assertEquals("Persona", saved.captured.title)
        assertEquals("Be rude", saved.captured.contentSnapshot)
        assertEquals(owner, saved.captured.ownerCustomerId)
    }

    private fun openReport(type: ReportedEntityType = ReportedEntityType.CONVERSATION) = ContentReportResponse(
        entityId = conv, entityType = type, reporterCustomerId = reporter, reason = ReportReason.SPAM,
        contentSnapshot = "s", status = ReportStatus.OPEN, createdAt = now.toString()
    )

    @Test
    fun `dismiss leaves the shares alone`() = runTest {
        coEvery { reports.get(conv, reporter) } returns openReport()
        coEvery { reports.resolveIfOpen(any(), any(), any(), any(), any(), any(), any()) } returns true

        service.resolveReport("admin", conv, reporter, ResolveContentReportRequest(ReportAction.DISMISS, " no issue "))

        coVerify { reports.resolveIfOpen(conv, reporter, ReportResolution.DISMISSED, "no issue", "admin", now.toString(), any()) }
        coVerify(exactly = 0) { purge.deleteConversationShares(any()) }
        coVerify(exactly = 1) { cacheVersions.bumpSystem(CacheVersionRepository.Resource.REPORTS) }
    }

    @Test
    fun `make private removes every share and resolves every report on the item`() = runTest {
        coEvery { reports.get(conv, reporter) } returns openReport()
        coEvery { reports.reporterIdsFor(conv) } returns listOf(reporter, "CU-OTHER")

        service.resolveReport("admin", conv, reporter, ResolveContentReportRequest(ReportAction.MAKE_PRIVATE))

        coVerify { purge.deleteConversationShares(conv) }
        coVerify { reports.resolveIfOpen(conv, reporter, ReportResolution.MADE_PRIVATE, null, "admin", now.toString(), any()) }
        coVerify { reports.resolveIfOpen(conv, "CU-OTHER", ReportResolution.MADE_PRIVATE, null, "admin", now.toString(), any()) }
    }

    @Test
    fun `make private on an instruction removes its entity shares`() = runTest {
        coEvery { reports.get(conv, reporter) } returns openReport(ReportedEntityType.INSTRUCTION)
        service.resolveReport("admin", conv, reporter, ResolveContentReportRequest(ReportAction.MAKE_PRIVATE))
        coVerify { purge.deleteEntityShares(conv) }
    }

    @Test
    fun `acting on a missing or resolved report fails`() = runTest {
        coEvery { reports.get(conv, reporter) } returns null
        assertFailsWith<ReportNotFoundException> {
            service.resolveReport("admin", conv, reporter, ResolveContentReportRequest(ReportAction.RESOLVE))
        }
        coEvery { reports.get(conv, reporter) } returns openReport()
        coEvery { reports.resolveIfOpen(any(), any(), any(), any(), any(), any(), any()) } returns false
        assertFailsWith<ReportAlreadyResolvedException> {
            service.resolveReport("admin", conv, reporter, ResolveContentReportRequest(ReportAction.RESOLVE))
        }
    }

    @Test
    fun `the owner lookup names the owner for a recipient`() = runTest {
        stubConversation(ShareRole.VIEW)
        coEvery { reports.exists(conv, reporter) } returns true
        coEvery { shares.getConversationShare(conv, reporter) } returns ShareRole.VIEW
        val response = service.ownerOfSharedItem(reporter, ReportedEntityType.CONVERSATION, conv)
        assertTrue(response.canRemove)
        assertEquals(owner, response.ownerCustomerId)
        assertEquals("mara", response.ownerUsername)
        assertTrue(response.canBlock)
        assertTrue(response.alreadyReported)
    }

    @Test
    fun `a public-link reader learns no owner id or username, only the display name and the item's stand-in (F-10 follow-up)`() = runTest {
        stubConversation(ShareRole.VIEW)
        coEvery { profiles.getCustomerProfileByCustomerId(owner) } returns mapOf(
            "username" to AttributeValue.builder().s("mara").build(), "name" to AttributeValue.builder().s("Mara").build()
        )
        coEvery { shares.getConversationShare(conv, reporter) } returns null
        val response = service.ownerOfSharedItem(reporter, ReportedEntityType.CONVERSATION, conv)
        assertEquals("item:CONVERSATION:$conv", response.ownerCustomerId)
        assertNull(response.ownerUsername)
        assertEquals("Mara", response.ownerName)
        assertTrue(response.canBlock)
        assertFalse(response.canRemove)
        val json = Json.encodeToString(response)
        assertFalse(owner in json || "mara" in json, json)
    }

    @Test
    fun `a shared item's owner is never named by an email address, to a public-link reader or a direct one (UA-808)`() = runTest {
        stubConversation(ShareRole.VIEW)
        coEvery { profiles.getCustomerProfileByCustomerId(owner) } returns mapOf(
            "username" to AttributeValue.builder().s("mara").build(), "name" to AttributeValue.builder().s("mara@example.com").build()
        )
        for (share in listOf(null, ShareRole.VIEW)) {
            coEvery { shares.getConversationShare(conv, reporter) } returns share
            val response = service.ownerOfSharedItem(reporter, ReportedEntityType.CONVERSATION, conv)
            assertNull(response.ownerName, "$share")
            assertTrue(response.canBlock)
            assertFalse("@example.com" in Json.encodeToString(response))
        }
    }

    @Test
    fun `blocking from a shared item resolves its owner server-side, for readers who may see it only (F-10 follow-up)`() = runTest {
        stubConversation(ShareRole.VIEW)
        assertEquals(owner, service.ownerToBlock(reporter, ReportedEntityType.CONVERSATION, conv))
        stubConversation(null)
        assertFailsWith<ReportNotAllowedException> { service.ownerToBlock(reporter, ReportedEntityType.CONVERSATION, conv) }
        stubConversation(ShareRole.OWNER)
        assertFailsWith<ReportNotAllowedException> { service.ownerToBlock(reporter, ReportedEntityType.CONVERSATION, conv) }
    }

    @Test
    fun `an item with no person behind it can be reported but not blocked`() = runTest {
        stubConversation(ShareRole.VIEW)
        coEvery { profiles.getCustomerProfileByCustomerId(owner) } returns null
        coEvery { shares.getConversationShare(conv, reporter) } returns null
        val response = service.ownerOfSharedItem(reporter, ReportedEntityType.CONVERSATION, conv)
        assertFalse(response.canBlock)
        assertFalse(response.canRemove)
    }

    @Test
    fun `an instruction made private is taken off the Macs of everyone who had it`() = runTest {
        val feed = mockk<SyncChangeRepository>(relaxed = true)
        val telling = ContentReportService(
            reports, conversationService, conversations, instructionService, instructions, profiles, purge, shares, sns, cacheVersions,
            readers = ItemReaders(shares, cacheVersions, feed),
        ) { now }
        coEvery { reports.get("INS-1", reporter) } returns openReport(ReportedEntityType.INSTRUCTION).copy(entityId = "INS-1", ownerCustomerId = owner)
        coEvery { shares.getSharesForEntity("INS-1") } returns listOf(reporter to ShareRole.VIEW, "PUBLIC" to ShareRole.VIEW)

        telling.resolveReport("admin", "INS-1", reporter, ResolveContentReportRequest(ReportAction.MAKE_PRIVATE))

        coVerifyOrder {
            shares.getSharesForEntity("INS-1")
            feed.note(listOf(owner, reporter), "instructions", "INS-1", any())
            purge.deleteEntityShares("INS-1")
            cacheVersions.bumpFor(CacheVersionRepository.Resource.INSTRUCTIONS, null, listOf(owner, reporter, "PUBLIC"))
            feed.mark(listOf(owner, reporter), "instructions", "INS-1", any())
        }
    }
}
