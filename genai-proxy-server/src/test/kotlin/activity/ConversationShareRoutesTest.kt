package com.genflowly.activity

import com.genflowly.service.opens
import com.genflowly.activity.conversation.registerCreateConversationShareRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Conversation
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.ShareRow
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** F-06 (UA-684): the conversation share routes answer a forbidden grant with a code, never a write. */
class ConversationShareRoutesTest {
    private val conv = "conv-1"
    private val owner = "CU-OWNER"
    private val editor = "CU-EDITOR"

    private val conversationRepo = mockk<ConversationRepository>(relaxed = true).also {
        coEvery { it.getConversationById(conv, any()) } returns Conversation(conversationId = conv, customerId = owner, client = "web")
        coEvery { it.isConversationArchived(conv, owner) } returns false
        it.opens(conv, emptyList())
    }
    private val shareRepo = mockk<ShareRepository>(relaxed = true).also {
        coEvery { it.getConversationShareRow(conv, any()) } returns null
        coEvery { it.getConversationShareRow(conv, editor) } returns ShareRow(editor, ShareRole.EDIT, owner)
    }
    private val profiles = mockk<CustomerProfileService>(relaxed = true)
    private val management = ConversationManagementService(
        ConversationService(conversationRepo, shareRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList())),
        conversationRepo, shareRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), com.genflowly.di.AppScope(), mockk(relaxed = true), ContentFilter(emptyList())
    )

    private fun ApplicationTestBuilder.setUp(caller: String) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(caller) } }
            bearer("apiKey") { authenticate { null } }
        }
        routing { registerCreateConversationShareRoutes(profiles, management) }
    }

    private suspend fun codeOf(response: HttpResponse) =
        response.status to Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content

    private suspend fun ApplicationTestBuilder.share(target: String, role: String) = client.post("/api/v1/conversation/share") {
        bearerAuth("k")
        contentType(ContentType.Application.Json)
        setBody("""{"conversationId":"$conv","targetCustomerId":"$target","role":"$role"}""")
    }

    @Test
    fun `a share for OWNER answers 400, the owner's own included`() = testApplication {
        setUp(owner)
        assertEquals(HttpStatusCode.BadRequest to "INVALID_REQUEST", codeOf(share("CU-TARGET", "OWNER")))
        coVerify(exactly = 0) { shareRepo.shareConversationWithCustomer(any(), any(), any(), any()) }
    }

    @Test
    fun `a collaborator's public link or EDIT grant answers 403 with the code`() = testApplication {
        setUp(editor)
        assertEquals(HttpStatusCode.Forbidden to "CONVERSATION_SHARE_FORBIDDEN", codeOf(share("PUBLIC", "VIEW")))
        assertEquals(HttpStatusCode.Forbidden to "CONVERSATION_SHARE_FORBIDDEN", codeOf(share("CU-TARGET", "EDIT")))
        coVerify(exactly = 0) { shareRepo.shareConversationWithCustomer(any(), any(), any(), any()) }
    }

    @Test
    fun `a collaborator removing the public link answers 403 with the code`() = testApplication {
        setUp(editor)
        val response = client.delete("/api/v1/conversation/share?conversationId=$conv&targetCustomerId=PUBLIC") { bearerAuth("k") }
        assertEquals(HttpStatusCode.Forbidden to "CONVERSATION_UNSHARE_FORBIDDEN", codeOf(response))
        coVerify(exactly = 0) { shareRepo.unshareConversationWithCustomer(any(), any()) }
    }
}
