package com.genflowly.activity

import com.genflowly.activity.generation.registerRunRoutes
import com.genflowly.messages.ConversationMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.RunsClient
import com.genflowly.service.ConversationAccessDeniedException
import com.genflowly.service.ConversationService
import com.genflowly.service.PendingRunIds
import com.genflowly.service.ReplySaves
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** A stream that picks a run up again ends as the first one did when the reply could not be saved (UA-853). */
class RunReattachLostReplyTest {

    private val caller = "CU-author"
    private val conv = "conv-1"
    private val runId = "run_1"

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val runsClient = mockk<RunsClient>()
    private val saves = ReplySaves()

    init {
        pending(runId)
        every { runsClient.streamRun(any(), runId, any()) } answers { flowOf(StreamChunk.Position(1), StreamChunk.Content("The answer.")) }
    }

    private fun pending(vararg runs: String) {
        coEvery { conversationService.pendingRunIdsIfAccessible(any(), any()) } returns
            PendingRunIds(caller, runs.toSet(), authors = runs.associateWith { caller })
    }

    private fun reattach(conversationId: String = conv, assert: suspend (HttpStatusCode, String) -> Unit) = testApplication {
        application {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("auth0") { authenticate { null } }
                bearer("apiKey") { authenticate { ApiKeyPrincipal(caller) } }
            }
            routing { registerRunRoutes(runsClient, mockk(relaxed = true), conversationService, replySaves = saves) }
        }
        val response = client.get("/api/v1/runs/$runId/stream?conversationId=$conversationId") { bearerAuth("gfy_test") }
        assert(response.status, response.bodyAsText())
    }

    @Test
    fun `the text comes whole, and then that it isn't saved`() {
        saves.started(runId)
        saves.ended(runId, conv, isLost = true)
        reattach { status, body ->
            assertEquals(HttpStatusCode.OK, status)
            assertContains(body, "The answer.")
            assertContains(body.trim().lines().last(), """{"t":"done","status":"error"""")
            assertContains(body.trim().lines().last(), """"c":"TURN_REPLY_NOT_SAVED","s":1}""")
        }
    }

    @Test
    fun `the end waits for the save that is still going`() {
        saves.started(runId)
        CoroutineScope(Dispatchers.IO).launch { delay(500); saves.ended(runId, conv, isLost = true) }
        reattach { _, body -> assertContains(body, "TURN_REPLY_NOT_SAVED") }
    }

    @Test
    fun `a saved reply ends ok`() {
        saves.started(runId)
        saves.ended(runId, conv, isLost = false)
        reattach { _, body -> assertEquals("""{"t":"done","status":"ok","s":1}""", body.trim().lines().last()) }
    }

    @Test
    fun `whoever comes back after the run hears it instead of a 404, which says the reply is saved`() {
        pending()
        reattach { status, body ->
            assertEquals(HttpStatusCode.NotFound, status)
            assertContains(body, "GENERATION_RUN_NOT_ACTIVE")
        }
        saves.ended(runId, conv, isLost = true)
        reattach { status, body ->
            assertEquals(HttpStatusCode.OK, status)
            assertTrue(body.startsWith("""{"t":"done","status":"error""""), body)
            assertFalse(body.contains("\"s\":"), "an event number would tell the apps that the reply came whole: $body")
            assertContains(body, "TURN_REPLY_NOT_SAVED")
            assertFalse(body.contains("The answer."), body)
        }
    }

    @Test
    fun `a run of another conversation, or of one the caller can't read, says nothing of its reply`() {
        pending()
        saves.ended(runId, conv, isLost = true)
        reattach("conv-2") { status, body ->
            assertEquals(HttpStatusCode.NotFound, status)
            assertFalse(body.contains("NOT_SAVED"), body)
        }
        coEvery { conversationService.pendingRunIdsIfAccessible(conv, any()) } throws
            ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)
        reattach { status, body ->
            assertEquals(HttpStatusCode.Forbidden, status)
            assertFalse(body.contains("NOT_SAVED"), body)
        }
    }
}
