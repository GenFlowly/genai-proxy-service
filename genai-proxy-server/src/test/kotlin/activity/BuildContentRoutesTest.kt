package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.Routes
import com.genflowly.activity.conversation.registerGetActivityDetailRoutes
import com.genflowly.activity.generation.registerGetAIUsageActivityRoutes
import com.genflowly.activity.generation.registerRunRoutes
import com.genflowly.activity.memory.registerMemoryRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.Space
import com.genflowly.providers.RunsClient
import com.genflowly.repository.ActivityDetailRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.PendingRun
import com.genflowly.repository.ShareRepository
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.HttpRequestBuilder
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * A build conversation's messages, their activity and its runs answer only
 * the Mac app (its user agent marker) and developer keys, on every route that
 * reads them by id: a reply's activity detail, a message's usage and learned
 * facts, and reattaching to or answering a run. Anyone else who can access
 * the conversation gets 403 CONVERSATION_OPENS_IN_MAC_APP; anyone who can't
 * gets the answer they always got, so the space tells them nothing. A chat
 * conversation answers as before.
 */
class BuildContentRoutesTest {

    private val owner = "CU1"

    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val shares = mockk<ShareRepository>(relaxed = true)
    private val details = mockk<ActivityDetailRepository>(relaxed = true)
    private val runsClient = mockk<RunsClient>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true)
    private val service = ConversationService(
        conversations, shares, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()),
    )

    private val record = Json.parseToJsonElement("""{"v":1,"steps":{"N:1":{"prompt":"Q?"}}}""").jsonObject

    private fun reply(conv: String) = Message(
        messageId = REPLY, conversationId = conv, text = "Done.", client = "REACT_APP", role = "assistant",
        customerId = owner, systemPrompt = "", aiConfig = emptyList(), previousMessageId = "u1",
        inputTokens = 10, outputTokens = 5, totalTokens = 15, learnedFactsJson = "[]",
    )

    private fun runOf(conv: String) = "run_$conv"

    init {
        for ((conv, space) in listOf(CHAT to Space.CHAT, BUILD to Space.BUILD)) {
            coEvery { conversations.getConversationById(conv, any()) } returns
                Conversation(conversationId = conv, customerId = owner, client = "REACT_APP", space = space)
            coEvery { conversations.getMessage(conv, REPLY) } returns reply(conv)
            coEvery { conversations.getPendingRuns(owner, conv) } returns
                listOf(PendingRun("u1", runOf(conv), "OPENAI", "gpt-5.4-nano"))
            coEvery { details.get(owner, conv, REPLY) } returns record
        }
        coEvery { shares.getConversationShare(any(), any()) } returns null
        coEvery { profiles.getCustomerIdForToken(SUB, AZP) } returns owner
        coEvery { profiles.getCustomerIdForToken(STRANGER_SUB, AZP) } returns "CU9"
        every { runsClient.streamRun(any(), any(), any()) } returns emptyFlow()
        coEvery { runsClient.resumeRun(any(), any(), any()) } returns true
    }

    private fun jwt(sub: String) =
        JWTPrincipal(JWT.decode(JWT.create().withSubject(sub).withClaim("azp", AZP).sign(Algorithm.none())))

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") {
                authenticate {
                    when (it.token) {
                        SIGNED_IN -> jwt(SUB)
                        STRANGER_SIGNED_IN -> jwt(STRANGER_SUB)
                        else -> null
                    }
                }
            }
            bearer("apiKey") { authenticate { if (it.token.startsWith("gfy_")) ApiKeyPrincipal(owner) else null } }
        }
        routing {
            registerGetActivityDetailRoutes(profiles, service, details)
            registerGetAIUsageActivityRoutes(service, profiles)
            registerRunRoutes(runsClient, profiles, service)
            registerMemoryRoutes(mockk(relaxed = true), profiles, service)
        }
    }

    private enum class Caller { BROWSER, MAC_APP, DEVELOPER_KEY, STRANGER }

    private fun HttpRequestBuilder.from(caller: Caller) {
        when (caller) {
            Caller.BROWSER -> {
                bearerAuth(SIGNED_IN)
                header(HttpHeaders.UserAgent, BROWSER_USER_AGENT)
            }
            Caller.MAC_APP -> {
                bearerAuth(SIGNED_IN)
                header(HttpHeaders.UserAgent, "$BROWSER_USER_AGENT GenflowlyDesktop/1.4.0 runner/${UUID.randomUUID()}")
            }
            Caller.DEVELOPER_KEY -> bearerAuth("gfy_test")
            Caller.STRANGER -> {
                bearerAuth(STRANGER_SIGNED_IN)
                header(HttpHeaders.UserAgent, BROWSER_USER_AGENT)
            }
        }
    }

    private suspend fun ApplicationTestBuilder.request(route: String, conv: String, caller: Caller): HttpResponse = when (route) {
        ACTIVITY_DETAIL -> client.get(
            Routes.MESSAGE_ACTIVITY_DETAIL.replace("{conversationId}", conv).replace("{messageId}", REPLY)
        ) { from(caller) }
        USAGE -> client.get("${Routes.GET_AI_USAGE}?conversationId=$conv&messageId=$REPLY") { from(caller) }
        LEARNED_FACTS -> client.get("${Routes.GET_LEARNED_FACTS}?conversationId=$conv&messageId=$REPLY") { from(caller) }
        REATTACH -> client.get("${Routes.REATTACH_RUN.replace("{runId}", runOf(conv))}?conversationId=$conv") { from(caller) }
        RESUME -> client.post("${Routes.RESUME_RUN.replace("{runId}", runOf(conv))}?conversationId=$conv") {
            from(caller)
            contentType(ContentType.Application.Json)
            setBody("""{"decision":"approve"}""")
        }
        else -> error("unknown route $route")
    }

    /** Each route's status and code for [caller] on [conv]. */
    private suspend fun ApplicationTestBuilder.answers(conv: String, caller: Caller, routes: List<String> = ALL_ROUTES) =
        routes.associateWith { route ->
            val response = request(route, conv, caller)
            val code = runCatching {
                Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content
            }.getOrNull()
            response.status to code
        }

    private fun everyRoute(status: HttpStatusCode, code: String? = null, routes: List<String> = ALL_ROUTES) =
        routes.associateWith { status to code }

    @Test
    fun `a chat conversation answers a browser as it always did`() = testApplication {
        setUp()

        assertEquals(everyRoute(HttpStatusCode.OK), answers(CHAT, Caller.BROWSER))
        coVerify(exactly = 1) { details.get(owner, CHAT, REPLY) }
        coVerify(exactly = 1) { runsClient.resumeRun(any(), runOf(CHAT), any()) }
    }

    @Test
    fun `a build conversation answers the Mac app`() = testApplication {
        setUp()

        assertEquals(everyRoute(HttpStatusCode.OK), answers(BUILD, Caller.MAC_APP))
        coVerify(exactly = 1) { details.get(owner, BUILD, REPLY) }
        coVerify(exactly = 1) { runsClient.resumeRun(any(), runOf(BUILD), any()) }
    }

    @Test
    fun `a build conversation is refused to a browser with the code, and nothing of it is read or run`() = testApplication {
        setUp()

        assertEquals(everyRoute(HttpStatusCode.Forbidden, "CONVERSATION_OPENS_IN_MAC_APP"), answers(BUILD, Caller.BROWSER))
        coVerify(exactly = 0) { details.get(any(), any(), any()) }
        verify(exactly = 0) { runsClient.streamRun(any(), any(), any()) }
        coVerify(exactly = 0) { runsClient.resumeRun(any(), any(), any()) }
    }

    @Test
    fun `a developer key reads a build conversation as before`() = testApplication {
        setUp()
        val keyRoutes = ALL_ROUTES - LEARNED_FACTS

        assertEquals(everyRoute(HttpStatusCode.OK, routes = keyRoutes), answers(BUILD, Caller.DEVELOPER_KEY, keyRoutes))
        assertEquals(everyRoute(HttpStatusCode.OK, routes = keyRoutes), answers(CHAT, Caller.DEVELOPER_KEY, keyRoutes))
        // Learned facts is a web-app route: a developer key never reached it, in either space.
        assertEquals(HttpStatusCode.Unauthorized, request(LEARNED_FACTS, BUILD, Caller.DEVELOPER_KEY).status)
        assertEquals(HttpStatusCode.Unauthorized, request(LEARNED_FACTS, CHAT, Caller.DEVELOPER_KEY).status)
    }

    @Test
    fun `a caller with no access gets the answer they always got, which says nothing of the space`() = testApplication {
        setUp()

        val expected = mapOf(
            ACTIVITY_DETAIL to (HttpStatusCode.NotFound to "CONVERSATION_MESSAGE_NOT_FOUND"),
            USAGE to (HttpStatusCode.NotFound to "GENERATION_USAGE_NOT_FOUND"),
            LEARNED_FACTS to (HttpStatusCode.NotFound to "MEMORY_MESSAGE_NOT_FOUND"),
            REATTACH to (HttpStatusCode.Forbidden to "ACCESS_DENIED"),
            RESUME to (HttpStatusCode.Forbidden to "ACCESS_DENIED"),
        )
        assertEquals(expected, answers(BUILD, Caller.STRANGER))
        assertEquals(expected, answers(CHAT, Caller.STRANGER))
    }

    @Test
    fun `a route that loads the conversation's row checks the space on it, without reading it again`() = testApplication {
        setUp()

        answers(CHAT, Caller.BROWSER, listOf(ACTIVITY_DETAIL, REATTACH, RESUME))

        coVerify(exactly = 3) { conversations.getConversationById(CHAT, any()) }
    }

    @Test
    fun `the author's own usage and learned facts read the conversation's row only outside the Mac app`() = testApplication {
        setUp()

        answers(BUILD, Caller.MAC_APP, listOf(USAGE, LEARNED_FACTS))
        answers(BUILD, Caller.DEVELOPER_KEY, listOf(USAGE))
        coVerify(exactly = 0) { conversations.getConversationById(any(), any()) }

        answers(CHAT, Caller.BROWSER, listOf(USAGE, LEARNED_FACTS))
        coVerify(exactly = 2) { conversations.getConversationById(CHAT, any()) }
    }

    private companion object {
        const val CHAT = "conv-chat"
        const val BUILD = "conv-build"
        const val REPLY = "a1"
        const val SUB = "auth0|ada"
        const val STRANGER_SUB = "auth0|eve"
        const val AZP = "web-client"
        const val SIGNED_IN = "signed-in"
        const val STRANGER_SIGNED_IN = "stranger-signed-in"
        const val BROWSER_USER_AGENT = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/142.0 Safari/537.36"

        const val ACTIVITY_DETAIL = "activity detail"
        const val USAGE = "message usage"
        const val LEARNED_FACTS = "learned facts"
        const val REATTACH = "run reattach"
        const val RESUME = "run resume"
        val ALL_ROUTES = listOf(ACTIVITY_DETAIL, USAGE, LEARNED_FACTS, REATTACH, RESUME)
    }
}
