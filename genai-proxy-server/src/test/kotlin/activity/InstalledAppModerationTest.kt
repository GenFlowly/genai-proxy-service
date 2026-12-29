package com.genflowly.activity

import com.genflowly.activity.moderation.registerModerationRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Conversation
import com.genflowly.models.ShareRole
import com.genflowly.providers.SnsNotifier
import com.genflowly.repository.ContentReportRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlock
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.BlockService
import com.genflowly.service.ContentReportService
import com.genflowly.service.ConversationService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import java.net.URLEncoder
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Report and Block for apps already installed (UA-688 follow-up): the iPhone builds in the App
 * Store (5ae27962) read `ownerCustomerId` and a blocked user's `customerId` as required strings,
 * and Mac 0.5.0's page blocks with `{"customerId": ownerCustomerId}`. Where the owner's id is
 * withheld from a public-link reader, the item's stand-in takes its place, and blocking, the
 * blocked list and unblocking all work through it, through the real services, without the
 * reader ever seeing the owner's id or username.
 */
class InstalledAppModerationTest {
    /** The shapes the installed apps decode: Swift `let x: String` is required and non-null. */
    @Serializable
    private data class InstalledSharedItemOwner(
        val ownerCustomerId: String,
        val ownerUsername: String? = null,
        val ownerName: String? = null,
        val canBlock: Boolean,
        val canRemove: Boolean,
        val alreadyReported: Boolean,
    )

    @Serializable
    private data class InstalledBlockedUser(val customerId: String, val username: String? = null, val name: String? = null, val blockedAt: String)

    /** The block today's web and iOS apps read. */
    @Serializable
    private data class TodaysBlockedUser(
        val customerId: String? = null,
        val username: String? = null,
        val name: String? = null,
        val entityType: String? = null,
        val entityId: String? = null,
        val blockedAt: String? = null,
    )

    private val decoder = Json { ignoreUnknownKeys = true }

    private val owner = "CUOWNER0000001"
    private val reader = "CUREADER000001"
    private val other = "CUOTHER0000001"
    private val friend = "CUFRIEND000001"
    private val publicConv = "11111111-1111-4111-8111-111111111111"
    private val privateConv = "22222222-2222-4222-8222-222222222222"
    private val standIn = "item:CONVERSATION:$publicConv"

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true)
    private val shares = mockk<ShareRepository>(relaxed = true)
    private val reportRepository = mockk<ContentReportRepository>(relaxed = true)
    private val instructions = mockk<InstructionRepository>(relaxed = true)
    private val blockRows = mutableListOf<CustomerBlock>()
    private val blockRepository = mockk<CustomerBlockRepository>(relaxed = true).also { repo ->
        coEvery { repo.block(any()) } answers {
            val row = firstArg<CustomerBlock>()
            if (blockRows.none { it.blockerCustomerId == row.blockerCustomerId && it.blockedCustomerId == row.blockedCustomerId }) blockRows += row
        }
        coEvery { repo.blocksBy(any()) } answers { blockRows.filter { it.blockerCustomerId == firstArg<String>() } }
        coEvery { repo.unblock(any(), any()) } answers {
            blockRows.removeAll { it.blockerCustomerId == firstArg<String>() && it.blockedCustomerId == secondArg<String>() }
            mockk(relaxed = true)
        }
    }
    private val reports = ContentReportService(
        reportRepository, conversationService, conversations, mockk<InstructionService>(relaxed = true),
        instructions, profiles, mockk<PurgeRepository>(relaxed = true), shares,
        mockk<SnsNotifier>(relaxed = true),
    )
    private val blocks = BlockService(
        blockRepository, shares, mockk<PurgeRepository>(relaxed = true), conversations, instructions, profiles,
    ) { Instant.parse("2026-12-25T10:00:00Z") }

    init {
        coEvery { conversations.getConversationById(publicConv, any()) } returns Conversation(conversationId = publicConv, customerId = owner, client = "web")
        coEvery { conversations.getConversationById(privateConv, any()) } returns Conversation(conversationId = privateConv, customerId = owner, client = "web")
        coEvery { conversationService.getConversationRole(any(), any()) } returns null
        coEvery { conversationService.getConversationRole(publicConv, reader) } returns ShareRole.VIEW
        coEvery { conversationService.getConversationRole(publicConv, other) } returns ShareRole.VIEW
        coEvery { conversationService.getConversationRole(publicConv, friend) } returns ShareRole.VIEW
        coEvery { conversationService.getConversationRole(publicConv, owner) } returns ShareRole.OWNER
        coEvery { shares.getConversationShare(any(), any()) } returns null
        coEvery { shares.getConversationShare(publicConv, friend) } returns ShareRole.VIEW
        coEvery { shares.conversationSharesWith(any()) } returns emptyList()
        coEvery { shares.entitySharesWith(any()) } returns emptyList()
        coEvery { reportRepository.exists(any(), any()) } returns false
        coEvery { instructions.getLatestInstructionVersion(any(), any()) } returns null
        coEvery { profiles.getCustomerProfileByCustomerId(any()) } returns null
        coEvery { profiles.getCustomerProfileByCustomerId(owner) } returns mapOf(
            "username" to AttributeValue.builder().s("mara").build(), "name" to AttributeValue.builder().s("Mara").build()
        )
        coEvery { profiles.getCustomerProfileByCustomerId(other) } returns mapOf(
            "username" to AttributeValue.builder().s("otto").build(), "name" to AttributeValue.builder().s("Otto").build()
        )
    }

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) { bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } } }
        routing { registerModerationRoutes(reports, blocks, mockk<CustomerProfileService>(relaxed = true)) }
    }

    private suspend fun ApplicationTestBuilder.ownerLookup(caller: String): HttpResponse =
        client.get("/api/v1/shared-item/owner?entityType=CONVERSATION&entityId=$publicConv") { bearerAuth(caller) }

    private suspend fun ApplicationTestBuilder.installedAppBlock(caller: String, customerId: String): HttpResponse =
        client.post("/api/v1/blocks") {
            bearerAuth(caller)
            contentType(ContentType.Application.Json)
            setBody("""{"customerId":${Json.encodeToString(String.serializer(), customerId)}}""")
        }

    private suspend fun ApplicationTestBuilder.blockedList(caller: String): HttpResponse = client.get("/api/v1/blocks") { bearerAuth(caller) }

    private fun encoded(id: String): String = URLEncoder.encode(id, Charsets.UTF_8).replace("+", "%20")

    private suspend fun codeOf(response: HttpResponse) =
        response.status to Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content

    private fun assertNoOwnerIdentity(body: String) =
        assertFalse(owner in body || "mara" in body, "the reader was handed the owner's id or username: $body")

    @Test
    fun `an installed app reads a public-link owner, blocks by the stand-in, lists it and unblocks it, never seeing the owner's id`() = testApplication {
        setUp()
        for (unblockPath in listOf(standIn, encoded(standIn))) {
            val lookup = ownerLookup(reader)
            assertEquals(HttpStatusCode.OK, lookup.status)
            val ownerBody = lookup.bodyAsText()
            assertNoOwnerIdentity(ownerBody)
            val read = decoder.decodeFromString(InstalledSharedItemOwner.serializer(), ownerBody)
            assertEquals(standIn, read.ownerCustomerId)
            assertEquals("Mara", read.ownerName)
            assertTrue(read.canBlock)

            val blocked = installedAppBlock(reader, read.ownerCustomerId)
            assertEquals(HttpStatusCode.OK, blocked.status)
            assertNoOwnerIdentity(blocked.bodyAsText())
            assertEquals(listOf(owner), blockRows.filter { it.blockerCustomerId == reader }.map { it.blockedCustomerId })
            installedAppBlock(reader, other)

            val list = blockedList(reader)
            val listBody = list.bodyAsText()
            assertNoOwnerIdentity(listBody)
            val listed = decoder.decodeFromString(ListSerializer(InstalledBlockedUser.serializer()), listBody)
            assertEquals(setOf(standIn, other), listed.map { it.customerId }.toSet())
            assertEquals("Mara", listed.single { it.customerId == standIn }.name)

            assertEquals(HttpStatusCode.OK, client.delete("/api/v1/blocks/$unblockPath") { bearerAuth(reader) }.status)
            assertEquals(listOf(other), blockRows.filter { it.blockerCustomerId == reader }.map { it.blockedCustomerId })
            assertEquals(HttpStatusCode.OK, client.delete("/api/v1/blocks/${encoded(other)}") { bearerAuth(reader) }.status)
            assertTrue(blockRows.isEmpty())
        }
    }

    @Test
    fun `someone the item is shared with directly still gets the owner's id, in the installed shape`() = testApplication {
        setUp()
        val read = decoder.decodeFromString(InstalledSharedItemOwner.serializer(), ownerLookup(friend).bodyAsText())
        assertEquals(owner to "mara", read.ownerCustomerId to read.ownerUsername)

        assertEquals(HttpStatusCode.OK, installedAppBlock(friend, read.ownerCustomerId).status)
        val listed = decoder.decodeFromString(ListSerializer(InstalledBlockedUser.serializer()), blockedList(friend).bodyAsText())
        assertEquals(listOf(owner to "mara"), listed.map { it.customerId to it.username })
    }

    @Test
    fun `today's apps block by the item and still list and unblock it`() = testApplication {
        setUp()
        val blocked = client.post("/api/v1/blocks") {
            bearerAuth(reader)
            contentType(ContentType.Application.Json)
            setBody("""{"entityType":"CONVERSATION","entityId":"$publicConv"}""")
        }
        assertEquals(HttpStatusCode.OK, blocked.status)
        val listBody = blockedList(reader).bodyAsText()
        assertNoOwnerIdentity(listBody)
        val listed = decoder.decodeFromString(ListSerializer(TodaysBlockedUser.serializer()), listBody).single()
        assertEquals(TodaysBlockedUser(standIn, null, "Mara", "CONVERSATION", publicConv), listed.copy(blockedAt = null))

        assertEquals(HttpStatusCode.OK, client.delete("/api/v1/blocks/${encoded(listed.customerId!!)}") { bearerAuth(reader) }.status)
        assertTrue(blockRows.isEmpty())
        installedAppBlock(reader, standIn)
        assertEquals(HttpStatusCode.OK, client.delete("/api/v1/blocks?entityType=CONVERSATION&entityId=$publicConv") { bearerAuth(reader) }.status)
        assertTrue(blockRows.isEmpty())
    }

    @Test
    fun `a forged stand-in blocks no one for an item the caller can't see, one that doesn't exist, or their own, and answers alike`() = testApplication {
        setUp()
        val refusals = listOf(
            installedAppBlock(reader, "item:CONVERSATION:$privateConv"),
            installedAppBlock(reader, "item:CONVERSATION:33333333-3333-4333-8333-333333333333"),
            installedAppBlock(reader, "item:INSTRUCTION:INS-NOPE"),
            installedAppBlock(reader, "item:PART:PRT-NOPE"),
            installedAppBlock(owner, standIn),
        ).map { codeOf(it) }

        assertEquals(List(refusals.size) { HttpStatusCode.Forbidden to "REPORT_NOT_ALLOWED" }, refusals)
        assertTrue(blockRows.isEmpty())
    }

    @Test
    fun `a malformed stand-in is refused, and never read as a customer id`() = testApplication {
        setUp()
        for (id in listOf("item:", "item:NOTE:x", "item:CONVERSATION:", "item:CONVERSATION", "item:conversation:$publicConv")) {
            assertEquals(HttpStatusCode.BadRequest to "INVALID_REQUEST", codeOf(installedAppBlock(reader, id)), id)
            assertEquals(HttpStatusCode.BadRequest to "INVALID_REQUEST", codeOf(client.delete("/api/v1/blocks/${encoded(id)}") { bearerAuth(reader) }), id)
        }
        assertTrue(blockRows.isEmpty())
        coVerify(exactly = 0) { profiles.getCustomerProfileByCustomerId(match { it.startsWith("item:") }) }
    }

    @Test
    fun `a stand-in lifts only the caller's own block made from that item`() = testApplication {
        setUp()
        installedAppBlock(other, standIn)
        blocks.block(reader, owner)
        val before = blockRows.toList()

        assertEquals(HttpStatusCode.OK, client.delete("/api/v1/blocks/${encoded(standIn)}") { bearerAuth(reader) }.status)
        assertEquals(HttpStatusCode.OK, client.delete("/api/v1/blocks/${encoded("item:CONVERSATION:$privateConv")}") { bearerAuth(reader) }.status)

        assertEquals(before, blockRows)
        coVerify(exactly = 0) { blockRepository.unblock(any(), any()) }
    }
}
