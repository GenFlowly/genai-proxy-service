package com.genflowly.activity

import com.genflowly.config.ConversationReads
import com.genflowly.service.opens
import com.genflowly.activity.conversation.registerGetConversationRoutes
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AttachmentRef
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationService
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
import io.mockk.every
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** F-10 (UA-688): GET /api/v1/chat without a credential, over HTTP. */
class PublicConversationRoutesTest {
    private val owner = "CU-OWNER-1111"
    private val conversationRepo = mockk<ConversationRepository>(relaxed = true) { every { reads } returns ConversationReads() }
    private val shareRepo = mockk<ShareRepository>(relaxed = true)
    private val conversations = ConversationService(conversationRepo, shareRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { null } }
        }
        routing { registerGetConversationRoutes(mockk(relaxed = true), conversations) }
        coEvery { shareRepo.getConversationShare(any(), any()) } returns null
        coEvery { conversationRepo.getConversationById(any()) } returns null
    }

    private fun stubPublic(conv: String) {
        coEvery { conversationRepo.getConversationById(conv) } returns Conversation(conversationId = conv, customerId = owner, client = "REACT_APP")
        coEvery { shareRepo.getConversationShare(conv, "PUBLIC") } returns ShareRole.VIEW
        conversationRepo.opens(conv, listOf(
            Message(
                messageId = "u1", conversationId = conv, text = "my results", client = "REACT_APP", role = "user", customerId = owner,
                sequence = 1, systemPrompt = "", aiConfig = emptyList(), previousMessageId = null, instructionId = "INS-PRIVATE",
                attachments = listOf(AttachmentRef("att-1", "customers/$owner/attachments/att-1", "image/png")),
            ),
            Message(
                messageId = "a1", conversationId = conv, text = "the answer", client = "REACT_APP", role = "assistant", customerId = owner,
                sequence = 2, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-4o")), previousMessageId = "u1",
                inputTokens = 12, costUsd = 0.4,
            ),
        ))
    }

    @Test
    fun `an anonymous read of a public conversation carries no customer id, key, instruction id or cost`() = testApplication {
        setUp()
        stubPublic("conv-pub")

        val response = client.get("/api/v1/chat?conversationId=conv-pub")
        val body = response.bodyAsText()

        assertEquals(HttpStatusCode.OK, response.status)
        assertTrue("my results" in body && "the answer" in body)
        assertFalse(owner in body)
        assertFalse("INS-PRIVATE" in body)
        assertFalse("costUsd\":0.4" in body)
        assertFalse("inputTokens\":12" in body)
    }

    @Test
    fun `an anonymous read of a conversation that isn't public answers 403 ACCESS_DENIED as before`() = testApplication {
        setUp()

        val response = client.get("/api/v1/chat?conversationId=00000000-0000-4000-8000-000000000000")

        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("ACCESS_DENIED", Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content)
    }
}
