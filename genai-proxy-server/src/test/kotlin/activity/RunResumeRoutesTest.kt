package com.genflowly.activity

import com.genflowly.activity.generation.registerRunRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Conversation
import com.genflowly.models.ShareRole
import com.genflowly.providers.RunsClient
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.PendingRun
import com.genflowly.repository.ShareRepository
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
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

/**
 * An answer to a paused run (a Human check, ask_user, an Approval step or a
 * gated tool call) can approve an email or a tool call, so only the
 * conversation's owner, or someone it's shared with directly to edit, may send
 * one. A viewer, a public-link visitor or a blocked editor is refused and the
 * run keeps waiting.
 */
class RunResumeRoutesTest {

    private val conv = "conv-1"
    private val owner = "CU-OWNER"
    private val runId = "run_abc"

    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val shares = mockk<ShareRepository>(relaxed = true)
    private val blocks = mockk<CustomerBlockRepository>(relaxed = true)
    private val runsClient = mockk<RunsClient>()
    private val service = ConversationService(
        conversations, shares, mockk(relaxed = true), mockk(relaxed = true), blocks, ContentFilter(emptyList()),
    )

    init {
        coEvery { conversations.getConversationById(conv, any()) } returns Conversation(conversationId = conv, customerId = owner, client = "REACT_APP")
        coEvery { conversations.getPendingRuns(owner, conv) } returns listOf(PendingRun("msg-1", runId, "OPENAI", "gpt-5.4-nano"))
        coEvery { shares.getConversationShare(any(), any()) } returns null
        coEvery { blocks.isBlockedEitherWay(any(), any()) } returns false
        coEvery { runsClient.resumeRun(any(), any(), any()) } returns true
    }

    private fun ApplicationTestBuilder.app(caller: String) {
        application {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("auth0") { authenticate { null } }
                bearer("apiKey") { authenticate { ApiKeyPrincipal(caller) } }
            }
            routing { registerRunRoutes(runsClient, mockk(relaxed = true), service) }
        }
    }

    private suspend fun ApplicationTestBuilder.answer(run: String = runId): HttpResponse =
        client.post("/api/v1/runs/$run/resume?conversationId=$conv") {
            bearerAuth("gfy_test")
            contentType(ContentType.Application.Json)
            setBody("""{"decision":"approve"}""")
        }

    private suspend fun codeOf(response: HttpResponse): String? =
        Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content

    @Test
    fun `the owner answers`() = testApplication {
        app(owner)
        assertEquals(HttpStatusCode.OK, answer().status)
        coVerify(exactly = 1) { runsClient.resumeRun(owner, runId, """{"decision":"approve"}""") }
    }

    @Test
    fun `someone the conversation is shared with to edit answers`() = testApplication {
        coEvery { shares.getConversationShare(conv, "CU-EDITOR") } returns ShareRole.EDIT
        app("CU-EDITOR")
        assertEquals(HttpStatusCode.OK, answer().status)
        // The engine serves the run only to the account it ran as, the owner.
        coVerify(exactly = 1) { runsClient.resumeRun(owner, runId, any()) }
    }

    @Test
    fun `a viewer is refused and the run keeps waiting`() = testApplication {
        coEvery { shares.getConversationShare(conv, "CU-VIEWER") } returns ShareRole.VIEW
        app("CU-VIEWER")
        val response = answer()
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("GENERATION_RUN_ANSWER_FORBIDDEN", codeOf(response))
        coVerify(exactly = 0) { runsClient.resumeRun(any(), any(), any()) }
    }

    @Test
    fun `a public-link visitor is refused, even when the link lets people edit`() {
        for (publicRole in listOf(ShareRole.VIEW, ShareRole.EDIT)) {
            coEvery { shares.getConversationShare(conv, "PUBLIC") } returns publicRole
            testApplication {
                app("CU-STRANGER")
                val response = answer()
                assertEquals(HttpStatusCode.Forbidden, response.status, "public $publicRole")
                assertEquals("GENERATION_RUN_ANSWER_FORBIDDEN", codeOf(response))
            }
        }
        coVerify(exactly = 0) { runsClient.resumeRun(any(), any(), any()) }
    }

    @Test
    fun `an editor blocked by or blocking the owner is refused`() = testApplication {
        coEvery { shares.getConversationShare(conv, "CU-EDITOR") } returns ShareRole.EDIT
        coEvery { blocks.isBlockedEitherWay("CU-EDITOR", owner) } returns true
        app("CU-EDITOR")
        val response = answer()
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("GENERATION_RUN_ANSWER_FORBIDDEN", codeOf(response))
        coVerify(exactly = 0) { runsClient.resumeRun(any(), any(), any()) }
    }

    @Test
    fun `someone with no access gets the plain access denial`() = testApplication {
        app("CU-STRANGER")
        val response = answer()
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("ACCESS_DENIED", codeOf(response))
        coVerify(exactly = 0) { runsClient.resumeRun(any(), any(), any()) }
    }

    @Test
    fun `a run that isn't pending for the conversation is not found`() = testApplication {
        app(owner)
        assertEquals(HttpStatusCode.NotFound, answer("run_other").status)
        coVerify(exactly = 0) { runsClient.resumeRun(any(), any(), any()) }
    }
}
