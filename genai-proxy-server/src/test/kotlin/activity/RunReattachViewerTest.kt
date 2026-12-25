package com.genflowly.activity

import com.genflowly.activity.generation.registerRunRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Message
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.RunsClient
import com.genflowly.service.ConversationService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.Application
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.flowOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Watching someone else's turn live (the owner watching a collaborator, a
 * collaborator or a signed-in public-link reader watching the owner): the
 * reattach stream relays the reply's text, its stop reason and the redacted
 * activity, and leaves out what only the turn's author sees: the model's tool
 * calls, a request for the author's input, and the storage keys of the files
 * its tools made. The author gets every frame.
 */
class RunReattachViewerTest {
    private val viewer = "CU-viewer"
    private val author = "CU-author"
    private val conv = "conv-1"
    private val runId = "run_1"

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val runsClient = mockk<RunsClient>()

    private val toolCalls = """[{"id":"c1","name":"send_email","args":{"to":"doctor@example.com","body":"My A1c is 8.1"}}]"""
    private val artifacts = """[{"artifact_id":"art-1","key":"customers/$author/attachments/art-1","media_type":"application/pdf","filename":"summary.pdf","size_bytes":10}]"""
    private val awaiting = """{"type":"approval","request_id":"r1","prompt":"Send this email to doctor@example.com?","args":{"body":"My A1c is 8.1"}}"""

    init {
        coEvery { conversationService.pendingRunIdsIfAccessible(conv, any()) } returns com.genflowly.service.PendingRunIds("CU-OWNER", setOf(runId))
        coEvery { conversationService.getLatestMessageId(conv) } returns "u1"
        coEvery { conversationService.getMessage(conv, "u1") } returns Message(
            messageId = "u1", conversationId = conv, text = "hello", client = "REACT_APP", role = "user",
            customerId = author, systemPrompt = "", aiConfig = emptyList(), previousMessageId = null
        )
        every { runsClient.streamRun("CU-OWNER", runId, any()) } answers {
            flowOf(
                StreamChunk.Content("Drafting the email."), StreamChunk.ToolCalls(toolCalls), StreamChunk.GeneratedArtifacts(artifacts),
                StreamChunk.AwaitingInput(awaiting), StreamChunk.StopReason("end_turn"),
            )
        }
    }

    private fun Application.module(caller: String) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(caller) } }
        }
        routing { registerRunRoutes(runsClient, mockk(relaxed = true), conversationService) }
    }

    @Test
    fun `a viewer who isn't the author watches the text without tool calls, input requests or file keys`() = testApplication {
        application { module(viewer) }
        val response = client.get("/api/v1/runs/$runId/stream?conversationId=$conv") { bearerAuth("gfy_test") }
        assertEquals(HttpStatusCode.OK, response.status)
        val body = response.bodyAsText()
        assertTrue("Drafting the email." in body)
        assertTrue("\"t\":\"sr\"" in body)
        assertFalse("\"t\":\"tc\"" in body)
        assertFalse("\"t\":\"ai\"" in body)
        assertFalse("doctor@example.com" in body || "A1c" in body)
        assertFalse(author in body)
        assertTrue("\"t\":\"ga\"" in body && "summary.pdf" in body && "\"key\":\"\"" in body)
    }

    @Test
    fun `the author watches every frame`() = testApplication {
        application { module(author) }
        val body = client.get("/api/v1/runs/$runId/stream?conversationId=$conv") { bearerAuth("gfy_test") }.bodyAsText()
        assertTrue("\"t\":\"tc\"" in body && "\"t\":\"ai\"" in body)
        assertTrue("customers/$author/attachments/art-1" in body)
    }
}
