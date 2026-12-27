package com.genflowly.activity

import com.genflowly.Routes
import com.genflowly.activity.conversation.registerGetConversationRoutes
import com.genflowly.activity.sync.registerBuildSyncRoutes
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.config.configureRequestErrors
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.GetConversationResponse
import com.genflowly.service.BuildSyncService
import com.genflowly.service.ConversationService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.serialization.json.JsonObject

/** The routes that answer whole conversations keep what they read counted, for the caller they answer, until it is written (UA-799). */
class HeldReadRoutesTest {
    private val share = 20L * 1024 * 1024
    private val reads = ConversationReads(ConversationLimits(readHeapBytes = share / 2, budgetBytes = 2 * share, clientBudgetBytes = share, wait = 20.milliseconds))
    private val conversations = mockk<ConversationService>()
    private val sync = mockk<BuildSyncService>()

    /** What the reader of an answer held before it answered, taken as the repositories take it: from the lease of the request. */
    private suspend fun holdHalfAShare() = reads.current()!!.hold(share / 2)

    init {
        coEvery { conversations.getConversationHistory(any(), any(), any()) } coAnswers { holdHalfAShare(); GetConversationResponse(emptyList(), title = "T") }
        coEvery { sync.pull(any(), any(), any(), any(), any(), any()) } coAnswers { holdHalfAShare(); JsonObject(emptyMap()) }
    }

    private fun ApplicationTestBuilder.app() = application {
        configureRequestErrors()
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing {
            registerGetConversationRoutes(mockk(relaxed = true), conversations, reads)
            registerBuildSyncRoutes(sync, mockk(relaxed = true), reads = reads)
        }
    }

    private suspend fun ApplicationTestBuilder.open(caller: String?): HttpResponse =
        client.get("${Routes.GET_CONVERSATION}?conversationId=c") { caller?.let { bearerAuth(it) } }

    private suspend fun ApplicationTestBuilder.pull(caller: String?): HttpResponse = client.get(Routes.SYNC_BUILD) { bearerAuth(caller!!) }

    private fun heldForTheCaller(request: suspend ApplicationTestBuilder.(String?) -> HttpResponse, caller: String?, client: String, other: String) = testApplication {
        app()
        assertEquals(HttpStatusCode.OK, request(caller).status)
        assertEquals(0L, reads.inUse, "given back with the last byte")
        reads.leased(client) {
            reads.current()!!.hold(share * 3 / 4)
            val refused = request(caller)
            assertEquals(HttpStatusCode.ServiceUnavailable, refused.status)
            assertContains(refused.bodyAsText(), "SERVER_BUSY")
            assertEquals(HttpStatusCode.OK, request(other).status, "another caller has a share of their own")
        }
        assertEquals(0L, reads.inUse)
    }

    @Test
    fun `an opened chat is held for the customer who opens it`() = heldForTheCaller({ open(it) }, "CU-1", "CU-1", other = "CU-2")

    @Test
    fun `everyone who opens a public link signed out is one client`() = heldForTheCaller({ open(it) }, null, ConversationReads.PUBLIC_CLIENT, other = "CU-2")

    @Test
    fun `a Mac's pull is held for its account`() = heldForTheCaller({ pull(it) }, "CU-1", "CU-1", other = "CU-2")
}
