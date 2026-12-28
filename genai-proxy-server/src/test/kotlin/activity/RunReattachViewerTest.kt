package com.genflowly.activity

import com.genflowly.activity.generation.registerRunRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Message
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.RunsClient
import com.genflowly.service.ConversationService
import com.genflowly.service.PendingRunIds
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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Watching someone else's turn live (the owner watching a collaborator, a
 * collaborator or a signed-in public-link reader watching the owner): the
 * reattach stream gives them an allowlist of frames, the reply's text, how it
 * ended, the run's position and a generic failure, and nothing of the
 * activity log (tool steps with their arguments, result excerpts and file
 * keys, coding steps, approval questions), tool calls, input requests,
 * sources, files or usage. The author is whoever started the run, recorded
 * on the pending run, not whoever wrote last. The author gets every frame.
 */
class RunReattachViewerTest {
    private val owner = "CU-OWNER"
    private val collaborator = "CU-EDITOR"
    private val conv = "conv-1"
    private val runId = "run_1"

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val runsClient = mockk<RunsClient>()

    private val toolsStep = """{"v":2,"at":900,"type":"step.end","id":"t1:1","kind":"tools","node":"t1","name":"Tools","calls":[""" +
        """{"id":"c1","seq":1,"name":"send_email","mode":"run","args":{"to":"doctor@example.com","body":"My A1c is 8.1"},""" +
        """"result_excerpt":"Sent to doctor@example.com","sources":[],""" +
        """"artifacts":[{"artifact_id":"art-1","key":"customers/$owner/attachments/art-1","filename":"labs.pdf"}]}]}"""
    private val codingStep = """{"v":2,"at":950,"type":"step.coding","id":"k1:1","node":"k1","prompt":"refactor billing for Dr. Patel","diff":"+secret_token = 1"}"""
    private val approvalEvent = """{"v":2,"at":960,"type":"approval.requested","question":"Send the A1c results to doctor@example.com?"}"""
    private val approval = """{"type":"approval","request_id":"r1","prompt":"Send the A1c results to doctor@example.com?","args":{"body":"My A1c is 8.1"}}"""
    private val toolCalls = """[{"id":"c1","name":"send_email","args":{"to":"doctor@example.com"}}]"""
    private val artifacts = """[{"artifact_id":"art-1","key":"customers/$owner/attachments/art-1","media_type":"application/pdf","filename":"labs.pdf","size_bytes":10}]"""
    private val sources = """[{"index":1,"title":"A1c history","url":"","origin":"knowledge","ref":{"type":"note","key":"note-9"}}]"""

    init {
        coEvery { conversationService.pendingRunIdsIfAccessible(conv, any()) } returns
            PendingRunIds(owner, setOf(runId), authors = mapOf(runId to owner))
        // The collaborator wrote the latest message while the owner's run is still going.
        coEvery { conversationService.getLatestMessageId(conv, any()) } returns "u2"
        coEvery { conversationService.getMessage(conv, "u2") } returns Message(
            messageId = "u2", conversationId = conv, text = "and me", client = "REACT_APP", role = "user",
            customerId = collaborator, systemPrompt = "", aiConfig = emptyList(), previousMessageId = "a1"
        )
        every { runsClient.streamRun(owner, runId, any()) } answers {
            flowOf(
                StreamChunk.RunStarted(runId, 0, 12), StreamChunk.Content("Drafting the email."),
                StreamChunk.Activity(toolsStep), StreamChunk.Activity(codingStep), StreamChunk.Activity(approvalEvent),
                StreamChunk.ActivityDetail("""{"id":"t1:1","excerpt":"My A1c is 8.1"}"""),
                StreamChunk.ToolCalls(toolCalls), StreamChunk.GeneratedArtifacts(artifacts), StreamChunk.WebSources(sources),
                StreamChunk.AwaitingInput(approval), StreamChunk.ContentReset, StreamChunk.Content("Sent."),
                StreamChunk.Error("Provider said: key sk-live-abc rejected for doctor@example.com", "auth", detail = "vendor words"),
                StreamChunk.StopReason("end_turn"),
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

    private fun frameTypes(body: String): Set<String> =
        body.lines().map { it.trim() }.filter { it.startsWith("{") }
            .map { Json.parseToJsonElement(it).jsonObject.getValue("t").jsonPrimitive.content }.toSet()

    private fun assertNonAuthorView(body: String) {
        assertEquals(setOf("run", "c", "cr", "err", "sr", "done"), frameTypes(body))
        assertTrue("Drafting the email." in body && "Sent." in body && "end_turn" in body)
        for (secret in listOf("doctor@example.com", "A1c", "art-1", "customers/", "Dr. Patel", "secret_token", "note-9", "sk-live", "vendor words", "labs.pdf")) {
            assertFalse(secret in body, secret)
        }
    }

    @Test
    fun `a viewer who isn't the author gets only the text, how it ended and a generic failure`() = testApplication {
        application { module("CU-VIEWER") }
        val response = client.get("/api/v1/runs/$runId/stream?conversationId=$conv") { bearerAuth("gfy_test") }
        assertEquals(HttpStatusCode.OK, response.status)
        assertNonAuthorView(response.bodyAsText())
    }

    @Test
    fun `a collaborator who wrote the latest message still watches the owner's run as a non-author`() = testApplication {
        application { module(collaborator) }
        assertNonAuthorView(client.get("/api/v1/runs/$runId/stream?conversationId=$conv&fromSeq=0") { bearerAuth("gfy_test") }.bodyAsText())
    }

    @Test
    fun `the run's author watches every frame`() = testApplication {
        application { module(owner) }
        val body = client.get("/api/v1/runs/$runId/stream?conversationId=$conv") { bearerAuth("gfy_test") }.bodyAsText()
        assertTrue(setOf("ac", "tc", "ga", "ws", "ai").all { it in frameTypes(body) })
        assertTrue("customers/$owner/attachments/art-1" in body && "doctor@example.com" in body)
    }
}
