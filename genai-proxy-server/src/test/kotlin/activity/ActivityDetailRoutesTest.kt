package com.genflowly.activity

import com.genflowly.Routes
import com.genflowly.activity.conversation.registerGetActivityDetailRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.repository.ActivityDetailRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * A reply's step texts go to its author only: the rule that gives the author
 * the unredacted activity log. Everyone else, and a reply with no record,
 * gets the same 404.
 */
class ActivityDetailRoutesTest {

    private val conv = "conv-1"
    private val owner = "CU1"
    private val editor = "CU2"

    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val shares = mockk<ShareRepository>(relaxed = true)
    private val details = mockk<ActivityDetailRepository>(relaxed = true)
    private val service = ConversationService(conversations, shares, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))

    private val record = Json.parseToJsonElement("""{"v":1,"steps":{"N:1":{"system":"You are kind.","prompt":"Q?"}}}""").jsonObject

    private fun reply(id: String, author: String) = Message(
        messageId = id, conversationId = conv, text = "hi", client = "REACT_APP", role = "assistant",
        customerId = author, systemPrompt = "", aiConfig = emptyList(), previousMessageId = "u1",
    )

    init {
        coEvery { conversations.getConversationById(conv, any()) } returns Conversation(conversationId = conv, customerId = owner, client = "REACT_APP")
        coEvery { shares.getConversationShare(any(), any()) } returns null
        coEvery { shares.getConversationShare(conv, editor) } returns ShareRole.EDIT
        coEvery { conversations.getMessage(conv, "a1") } returns reply("a1", owner)
        coEvery { conversations.getMessage(conv, "a2") } returns reply("a2", editor)
        coEvery { details.get(owner, conv, "a1") } returns record
        coEvery { details.get(editor, conv, "a2") } returns record
    }

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerGetActivityDetailRoutes(mockk<CustomerProfileService>(relaxed = true), service, details) }
    }

    private fun path(conversationId: String, messageId: String) =
        Routes.MESSAGE_ACTIVITY_DETAIL.replace("{conversationId}", conversationId).replace("{messageId}", messageId)

    @Test
    fun `the author reads the record`() = testApplication {
        setUp()

        val response = client.get(path(conv, "a1")) { bearerAuth(owner) }

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(record, Json.parseToJsonElement(response.bodyAsText()))
    }

    @Test
    fun `a share recipient reads the replies they wrote, from their own prefix`() = testApplication {
        setUp()

        val response = client.get(path(conv, "a2")) { bearerAuth(editor) }

        assertEquals(HttpStatusCode.OK, response.status)
        coVerify { details.get(editor, conv, "a2") }
    }

    @Test
    fun `another customer gets not found, even the owner on a reply someone else wrote`() = testApplication {
        setUp()

        val recipient = client.get(path(conv, "a1")) { bearerAuth(editor) }
        val ownerOnTheirs = client.get(path(conv, "a2")) { bearerAuth(owner) }
        val stranger = client.get(path(conv, "a1")) { bearerAuth("CU9") }

        assertEquals(HttpStatusCode.NotFound, recipient.status)
        assertEquals(HttpStatusCode.NotFound, ownerOnTheirs.status)
        assertEquals(HttpStatusCode.NotFound, stranger.status)
        assertTrue(stranger.bodyAsText().contains("CONVERSATION_MESSAGE_NOT_FOUND"))
        coVerify(exactly = 0) { details.get(any(), any(), "a1") }
    }

    @Test
    fun `a reply with no record, or no such reply, is not found`() = testApplication {
        setUp()
        coEvery { details.get(owner, conv, "a1") } returns null

        val noRecord = client.get(path(conv, "a1")) { bearerAuth(owner) }
        val noReply = client.get(path(conv, "a404")) { bearerAuth(owner) }

        assertEquals(HttpStatusCode.NotFound, noRecord.status)
        assertEquals(HttpStatusCode.NotFound, noReply.status)
    }

    @Test
    fun `an id that can't name a key is not found, and nothing is read`() = testApplication {
        setUp()

        val response = client.get(path(conv, "a1.json%2F..")) { bearerAuth(owner) }

        assertEquals(HttpStatusCode.NotFound, response.status)
        coVerify(exactly = 0) { conversations.getMessage(any(), any()) }
    }
}
