package com.genflowly.activity

import ch.qos.logback.classic.Level
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.core.read.ListAppender
import com.genflowly.Routes
import com.genflowly.activity.generation.registerGenerateTextRoutes
import com.genflowly.activity.generation.registerGenerateTextStreamRoutes
import com.genflowly.config.ConversationReads
import com.genflowly.di.AppScope
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Conversation
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationService
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.GenerationOrchestrator
import com.genflowly.service.entitlementServiceWith
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.slf4j.LoggerFactory
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * A turn into a conversation the caller can't write to (one they can only
 * view, or someone else's) is refused 403 CONVERSATION_WRITE_FORBIDDEN on
 * both generate routes, before anything is saved, and isn't logged as a
 * server failure.
 */
class GenerationWriteAccessRoutesTest {

    private val conv = "conv-1"
    private val owner = "CU-OWNER"

    private val conversations = mockk<ConversationRepository>(relaxed = true) { every { reads } returns ConversationReads() }
    private val shares = mockk<ShareRepository>(relaxed = true)
    private val credentials = mockk<CustomerCredentialsService>()
    private val service = ConversationService(
        conversations, shares, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()),
    )
    private val orchestrator = GenerationOrchestrator(
        credentials, mockk(relaxed = true), service, mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), AppScope(),
        mockk(relaxed = true), mockk(relaxed = true), entitlementServiceWith(),
    )

    init {
        coEvery { conversations.getConversationById(conv) } returns Conversation(conversationId = conv, customerId = owner, client = "REACT_APP")
        coEvery { shares.getConversationShare(any(), any()) } returns null
        coEvery { shares.getConversationShare(conv, VIEWER) } returns ShareRole.VIEW
        coEvery { credentials.hasCustomerApiKey(any(), any()) } returns true
    }

    private val streamBody = """
        {"aiConfig":{"aiVendor":"OPENAI","model":"gpt-5.4-nano"},
         "prompt":{"instructionId":"","instructionVersion":"","prompt":"Hello"},
         "selectedResponseId":null,"conversationId":"$conv","client":"web"}
    """.trimIndent()
    private val batchBody = streamBody.replace(
        """"aiConfig":{"aiVendor":"OPENAI","model":"gpt-5.4-nano"}""",
        """"aiConfig":[{"aiVendor":"OPENAI","model":"gpt-5.4-nano"}]""",
    )

    /** The status and code each generate route answers [caller] with, and every log line written meanwhile. */
    private fun answers(caller: String): Pair<List<Pair<HttpStatusCode, String?>>, List<ILoggingEvent>> {
        val out = mutableListOf<Pair<HttpStatusCode, String?>>()
        val root = LoggerFactory.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME) as ch.qos.logback.classic.Logger
        val appender = ListAppender<ILoggingEvent>().apply { start() }
        val previous = root.level
        root.level = Level.ALL
        root.addAppender(appender)
        try {
            testApplication {
                install(ContentNegotiation) { json() }
                install(Authentication) {
                    bearer("apiKey") { authenticate { ApiKeyPrincipal(caller) } }
                    bearer("auth0") { authenticate { null } }
                }
                routing {
                    registerGenerateTextStreamRoutes(orchestrator, mockk(relaxed = true), mockk(relaxed = true))
                    registerGenerateTextRoutes(orchestrator, mockk(relaxed = true), mockk(relaxed = true))
                }
                listOf(Routes.GENERATE_TEXT_STREAM to streamBody, Routes.GENERATE_TEXT to batchBody).forEach { (route, body) ->
                    val response = client.post(route) {
                        bearerAuth("gfy_test")
                        contentType(ContentType.Application.Json)
                        setBody(body)
                    }
                    val code = Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content
                    out += response.status to code
                }
            }
        } finally {
            root.detachAppender(appender)
            root.level = previous
        }
        return out to appender.list.toList()
    }

    private fun assertRefused(caller: String) {
        val (statuses, logs) = answers(caller)

        assertEquals(List(2) { HttpStatusCode.Forbidden to "CONVERSATION_WRITE_FORBIDDEN" }, statuses)
        assertEquals(emptyList(), logs.filter { it.level.isGreaterOrEqual(Level.ERROR) }.map { "${it.loggerName}: ${it.formattedMessage}" })
        coVerify(exactly = 0) { conversations.createMessage(any(), any(), any()) }
        coVerify(exactly = 0) { conversations.createConversation(any()) }
    }

    @Test
    fun `someone the conversation is shared with to view is refused 403 on both routes`() = assertRefused(VIEWER)

    @Test
    fun `another customer's conversation is refused 403 on both routes`() = assertRefused("CU-STRANGER")

    private companion object {
        const val VIEWER = "CU-VIEWER"
    }
}
