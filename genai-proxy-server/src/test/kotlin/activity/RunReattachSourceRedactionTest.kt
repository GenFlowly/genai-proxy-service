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
 * Watching a shared conversation's reply live: the run's source list (`ws`)
 * and tool steps (`ac`) reach its author whole, and anyone else not at all:
 * they see the sources as the shared view shows them once the reply is saved.
 */
class RunReattachSourceRedactionTest {

    private val viewer = "CU-viewer"
    private val author = "CU-author"
    private val conv = "conv-1"
    private val runId = "run_1"

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val runsClient = mockk<RunsClient>()

    private val sources = """[{"index":1,"title":"Paris guide","url":"https://travel.example/paris","origin":"web"},""" +
        """{"index":2,"title":"Salary notes","url":"","origin":"knowledge","ref":{"type":"note","key":"note-9"}}]"""

    private val toolsEnd = """{"v":2,"at":900,"type":"step.end","id":"t1:1","kind":"tools","node":"t1","name":"Tools",""" +
        """"calls":[{"id":"c1","seq":1,"name":"search_knowledge_base","mode":"run","result_excerpt":"[1] Salary notes",""" +
        """"sources":[{"index":2,"title":"Salary notes","url":"","origin":"knowledge","ref":{"type":"note","key":"note-9"}}]}]}"""

    init {
        coEvery { conversationService.pendingRunIdsIfAccessible(conv, any()) } returns com.genflowly.service.PendingRunIds("CU-OWNER", setOf(runId), authors = mapOf(runId to author))
        coEvery { conversationService.getLatestMessageId(conv, any()) } returns "u1"
        coEvery { conversationService.getMessage(conv, "u1") } returns Message(
            messageId = "u1", conversationId = conv, text = "hello", client = "REACT_APP", role = "user",
            customerId = author, systemPrompt = "", aiConfig = emptyList(), previousMessageId = null
        )
        every { runsClient.streamRun("CU-OWNER", runId, any()) } answers {
            flowOf(StreamChunk.Activity(toolsEnd), StreamChunk.WebSources(sources), StreamChunk.Content("Done."))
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
    fun `a viewer who isn't the author watches the reply without the author's sources or tool steps`() = testApplication {
        application { module(viewer) }
        val response = client.get("/api/v1/runs/$runId/stream?conversationId=$conv") { bearerAuth("gfy_test") }
        assertEquals(HttpStatusCode.OK, response.status)
        val body = response.bodyAsText()
        assertFalse(body.contains("Salary notes") || body.contains("note-9"))
        assertFalse(body.contains("\"t\":\"ws\"") || body.contains("\"t\":\"ac\""))
        assertTrue(body.contains("Done."))
    }

    @Test
    fun `the author watches the reply with every source whole`() = testApplication {
        application { module(author) }
        val body = client.get("/api/v1/runs/$runId/stream?conversationId=$conv") { bearerAuth("gfy_test") }.bodyAsText()
        assertTrue(body.contains("Salary notes") && body.contains("note-9"))
    }
}
