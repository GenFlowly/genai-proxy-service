package com.genflowly.activity

import ch.qos.logback.classic.Level
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.core.read.ListAppender
import com.genflowly.Routes
import com.genflowly.activity.conversation.registerCreateConversationTitleRoutes
import com.genflowly.di.AppScope
import com.genflowly.models.AIGenerateResult
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Conversation
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.AgentResolutionService
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import com.genflowly.service.GenerationAgentExecutor
import io.ktor.client.request.bearerAuth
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
import org.slf4j.LoggerFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * POST /conversation/title answers only someone who can read the
 * conversation, as GET /chat does: its owner and the people it's shared with
 * get its title; anyone else gets the same 403 ACCESS_DENIED as for an id
 * with no conversation, and nothing is generated or stored for them.
 *
 * Its logs name the conversation and the prompt's length; the prompt and
 * the generated title are written only when content logging is on.
 */
class ConversationTitleRoutesTest {

    private val conv = "conv-1"
    private val untitled = "conv-untitled"
    private val prompt = "Plan a weekend in Lisbon"
    private val owner = "CU-OWNER"
    private val viewer = "CU-VIEWER"
    private val stranger = "CU-STRANGER"

    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val shares = mockk<ShareRepository>(relaxed = true)
    private val executor = mockk<GenerationAgentExecutor>()
    private val conversationService = ConversationService(
        conversations, shares, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()),
    )
    private val management = ConversationManagementService(
        conversationService, conversations, shares,
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk<AgentResolutionService> { coEvery { resolve(any(), any()) } returns mockk(relaxed = true) },
        executor,
        mockk(relaxed = true), AppScope(), mockk(relaxed = true), ContentFilter(emptyList()),
    )

    init {
        coEvery { conversations.getConversationById(conv, any()) } returns Conversation(conversationId = conv, customerId = owner, client = "REACT_APP")
        coEvery { conversations.getConversationById("conv-none", any()) } returns null
        coEvery { conversations.getConversationById(untitled, any()) } returns Conversation(conversationId = untitled, customerId = owner, client = "REACT_APP")
        coEvery { conversations.getConversationTitle(conv, owner) } returns "Trip to Lisbon"
        coEvery { conversations.getConversationTitle(untitled, owner) } returns null
        coEvery { conversations.updateConversationTitle(any(), any(), any()) } answers { thirdArg() }
        coEvery { shares.getConversationShare(any(), any()) } returns null
        coEvery { shares.getConversationShare(conv, viewer) } returns ShareRole.VIEW
        coEvery { executor.executeWithCustomerKey(any(), any(), any(), any()) } returns
            AIGenerateResult("\"Something Else\"", null, null, null, null)
    }

    private fun ApplicationTestBuilder.setUp(logContent: Boolean = false) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("auth0") { authenticate { null } }
        }
        routing { registerCreateConversationTitleRoutes(management, mockk(relaxed = true), logContent) }
    }

    private suspend fun ApplicationTestBuilder.title(caller: String, conversationId: String = conv): HttpResponse =
        client.post(Routes.CREATE_CONVERSATION_TITLE) {
            bearerAuth(caller)
            contentType(ContentType.Application.Json)
            setBody("""{"conversationId":"$conversationId","prompt":"$prompt"}""")
        }

    private suspend fun HttpResponse.field(name: String) =
        Json.parseToJsonElement(bodyAsText()).jsonObject[name]?.jsonPrimitive?.content

    /** Every log line written while the owner has a title generated for [untitled], with content logging as given. */
    private fun logsWhileTitling(logContent: Boolean): List<ILoggingEvent> {
        val root = LoggerFactory.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME) as ch.qos.logback.classic.Logger
        val appender = ListAppender<ILoggingEvent>().apply { start() }
        val previous = root.level
        root.level = Level.ALL
        root.addAppender(appender)
        try {
            testApplication {
                setUp(logContent)
                val response = title(owner, untitled)
                assertEquals(HttpStatusCode.OK, response.status)
                assertEquals("Something Else", response.field("title"))
            }
        } finally {
            root.detachAppender(appender)
            root.level = previous
        }
        return appender.list.toList()
    }

    @Test
    fun `the owner gets the conversation's title`() = testApplication {
        setUp()

        val response = title(owner)

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("Trip to Lisbon", response.field("title"))
        coVerify(exactly = 0) { executor.executeWithCustomerKey(any(), any(), any(), any()) }
    }

    @Test
    fun `someone it's shared with to view gets the title`() = testApplication {
        setUp()

        val response = title(viewer)

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("Trip to Lisbon", response.field("title"))
    }

    @Test
    fun `a stranger gets the no-access answer, and nothing is generated or stored for them`() = testApplication {
        setUp()

        val response = title(stranger)

        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("ACCESS_DENIED", response.field("code"))
        coVerify(exactly = 0) { conversations.getConversationTitle(any(), any()) }
        coVerify(exactly = 0) { executor.executeWithCustomerKey(any(), any(), any(), any()) }
        coVerify(exactly = 0) { conversations.updateConversationTitle(any(), any(), any()) }
    }

    @Test
    fun `an id with no conversation gets the same answer, so a stranger can't tell them apart`() = testApplication {
        setUp()

        val none = title(stranger, "conv-none")
        val notTheirs = title(stranger)

        assertEquals(HttpStatusCode.Forbidden to "ACCESS_DENIED", none.status to none.field("code"))
        assertEquals(none.status to none.bodyAsText(), notTheirs.status to notTheirs.bodyAsText())
        coVerify(exactly = 0) { executor.executeWithCustomerKey(any(), any(), any(), any()) }
    }

    @Test
    fun `the logs name the conversation and the prompt's length, never the prompt or the title`() {
        val logs = logsWhileTitling(logContent = false)

        val received = logs.single { it.formattedMessage.startsWith("Received CreateConversationTitle request") }
        assertEquals(Level.INFO, received.level)
        assertTrue(received.formattedMessage.contains("conversationId=$untitled"), received.formattedMessage)
        assertTrue(received.formattedMessage.contains("promptLength=${prompt.length}"), received.formattedMessage)
        val leaked = logs.filter { it.level.isGreaterOrEqual(Level.INFO) }
            .filter { it.formattedMessage.contains(prompt) || it.formattedMessage.contains("Something Else") }
        assertTrue(leaked.isEmpty(), leaked.joinToString { "${it.level} ${it.formattedMessage}" })
    }

    @Test
    fun `with content logging on, the payload is written as a separate line`() {
        val logs = logsWhileTitling(logContent = true)

        val received = logs.single { it.formattedMessage.startsWith("Received CreateConversationTitle request") }
        assertTrue(!received.formattedMessage.contains(prompt), received.formattedMessage)
        assertTrue(logs.any { it.formattedMessage.startsWith("CreateConversationTitle request payload") && it.formattedMessage.contains(prompt) })
    }
}
