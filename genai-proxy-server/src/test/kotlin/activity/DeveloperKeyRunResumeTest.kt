package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.activity.generation.registerRunRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Conversation
import com.genflowly.providers.RunsClient
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.PendingRun
import com.genflowly.repository.ShareRepository
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.EngineRuns
import com.genflowly.service.TestRuns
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
import io.ktor.server.auth.jwt.JWTPrincipal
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
 * A run that can go on to run a Coding step on the user's Mac takes no answer from a developer
 * API key (UA-705): a Mac engine run, a test run, and a conversation run a Mac started. The
 * answer could be the approval that gates the Coding step. A key still answers its own runs,
 * and a signed-in session answers all of them. "key" is a key of CU-OWNER's, "jwt" a session.
 */
class DeveloperKeyRunResumeTest {

    private val conv = "conv-1"
    private val owner = "CU-OWNER"
    private val cloudRun = "run_cloud"
    private val macRun = "run_mac"

    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val runsClient = mockk<RunsClient>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true).also {
        coEvery { it.getCustomerIdForToken(any(), any()) } returns owner
    }
    private val service = ConversationService(
        conversations, mockk<ShareRepository>(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk<CustomerBlockRepository>(relaxed = true), ContentFilter(emptyList()),
    )

    init {
        coEvery { conversations.getConversationById(conv, any()) } returns Conversation(conversationId = conv, customerId = owner, client = "REACT_APP")
        coEvery { conversations.getPendingRuns(owner, conv) } returns listOf(
            PendingRun("msg-1", cloudRun, "OPENAI", "gpt-5.4-nano", author = owner),
            PendingRun("msg-2", macRun, "OPENAI", "gpt-5.4-nano", author = owner, onMac = true),
        )
        coEvery { runsClient.resumeRun(any(), any(), any()) } returns true
    }

    private fun ApplicationTestBuilder.app() {
        application {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("auth0") {
                    authenticate { if (it.token == "jwt") JWTPrincipal(JWT.decode(JWT.create().withClaim("sub", "u").sign(Algorithm.none()))) else null }
                }
                bearer("apiKey") { authenticate { if (it.token == "key") ApiKeyPrincipal(owner) else null } }
            }
            routing { registerRunRoutes(runsClient, profiles, service, engineRelay = mockk(relaxed = true)) }
        }
    }

    private suspend fun ApplicationTestBuilder.answer(token: String, run: String, conversation: String? = conv): HttpResponse =
        client.post("/api/v1/runs/$run/resume" + (conversation?.let { "?conversationId=$it" } ?: "")) {
            bearerAuth(token)
            contentType(ContentType.Application.Json)
            setBody("""{"decision":"approve"}""")
        }

    private suspend fun HttpResponse.code(): String? = Json.parseToJsonElement(bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content

    @Test
    fun `a key can't answer a Mac engine run, a test run or a conversation run a Mac started`() = testApplication {
        app()
        val runs = listOf(
            answer("key", EngineRuns.newRunId(owner), conversation = null),
            answer("key", TestRuns.newRunId(owner), conversation = null),
            answer("key", macRun),
        )

        runs.forEach { assertEquals(HttpStatusCode.Forbidden to "GENERATION_RUN_ANSWER_NEEDS_SESSION", it.status to it.code()) }
        coVerify(exactly = 0) { runsClient.resumeRun(any(), any(), any()) }
    }

    @Test
    fun `a key answers a conversation run no Mac started, and a session answers every run`() = testApplication {
        app()

        assertEquals(HttpStatusCode.OK, answer("key", cloudRun).status)
        assertEquals(HttpStatusCode.OK, answer("jwt", macRun).status)
        assertEquals(HttpStatusCode.OK, answer("jwt", TestRuns.newRunId(owner), conversation = null).status)
        coVerify(exactly = 1) { runsClient.resumeRun(owner, cloudRun, any()) }
        coVerify(exactly = 1) { runsClient.resumeRun(owner, macRun, any()) }
    }

    @Test
    fun `a pending run keeps whether a Mac started it through its stored form, and reads the older forms as not`() {
        val runs = listOf(
            PendingRun("msg-2", macRun, "OPENAI", "gpt-5.4-nano", author = "CU-EDITOR", onMac = true),
            PendingRun("msg-2", macRun, "OPENAI", "gpt-5.4-nano", onMac = true),
            PendingRun("msg-1", cloudRun, "OPENAI", "gpt-5.4-nano", author = "CU-EDITOR"),
            PendingRun("msg-1", cloudRun, "OPENAI", "gpt-5.4-nano"),
        )

        runs.forEach { assertEquals(it, PendingRun.decode(it.encode())) }
        assertEquals(listOf("msg-1", cloudRun, "OPENAI", "gpt-5.4-nano", "CU-EDITOR").joinToString("\u001F"), runs[2].encode())
        assertEquals(false, PendingRun.decode(listOf("msg-1", cloudRun, "OPENAI", "gpt-5.4-nano").joinToString("\u001F"))!!.onMac)
        assertEquals(null, PendingRun.decode(listOf("msg-1", cloudRun, "OPENAI", "gpt-5.4-nano", "", "other").joinToString("\u001F")))
    }
}
