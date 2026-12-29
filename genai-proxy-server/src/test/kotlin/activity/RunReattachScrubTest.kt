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
 * Reconnecting to a reply mid-stream (UA-505): the vendor's own words never
 * reach the client, exactly as on the first connection. A vendor refusing a
 * key quotes it, so the error's detail and the activity's error_detail are
 * dropped for the author as much as for anyone else.
 */
class RunReattachScrubTest {

    private val author = "CU-author"
    private val conv = "conv-1"
    private val runId = "run_1"

    /** Key-shaped, built at run time so the source holds no key-shaped literal. */
    private val key = "sk-proj-" + (1..40).joinToString("") { "AbC9".substring(it % 4, it % 4 + 1) }

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val runsClient = mockk<RunsClient>()

    private val failedStep = """{"v":2,"at":900,"type":"step.end","id":"g:1","kind":"generation","node":"g","name":"Reply",""" +
        """"error_code":"TURN_PROVIDER_ERROR","error_detail":"Incorrect API key provided: $key"}"""

    init {
        coEvery { conversationService.pendingRunIdsIfAccessible(conv, any()) } returns com.genflowly.service.PendingRunIds("CU-OWNER", setOf(runId), authors = mapOf(runId to author))
        coEvery { conversationService.getLatestMessageId(conv, any()) } returns "u1"
        coEvery { conversationService.getMessage(conv, "u1") } returns Message(
            messageId = "u1", conversationId = conv, text = "hello", client = "REACT_APP", role = "user",
            customerId = author, systemPrompt = "", aiConfig = emptyList(), previousMessageId = null
        )
        every { runsClient.streamRun(any(), runId, any()) } answers {
            flowOf(
                StreamChunk.Content("Partial."),
                StreamChunk.Activity(failedStep),
                StreamChunk.Error(
                    message = "Authentication failed (openai)", errorType = "auth", code = "TURN_AUTH_FAILED",
                    params = mapOf("provider" to "openai"), detail = "Incorrect API key provided: $key",
                ),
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
    fun `the author reconnects and sees the error without the vendor's words`() = testApplication {
        application { module(author) }
        val response = client.get("/api/v1/runs/$runId/stream?conversationId=$conv") { bearerAuth("gfy_test") }
        assertEquals(HttpStatusCode.OK, response.status)
        val body = response.bodyAsText()
        assertFalse(body.contains(key), body)
        assertFalse(body.contains("Incorrect API key"), body)
        assertFalse(body.contains("error_detail"), body)
        assertTrue(body.contains("Partial.") && body.contains("TURN_AUTH_FAILED") && body.contains("TURN_PROVIDER_ERROR"), body)
    }
}
