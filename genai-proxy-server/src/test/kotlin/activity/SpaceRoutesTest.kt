package com.genflowly.activity

import com.genflowly.Routes
import com.genflowly.activity.conversation.registerAssignConversationProjectRoutes
import com.genflowly.activity.conversation.registerGetConversationRoutes
import com.genflowly.activity.conversation.registerGetCustomerConversationsPaginatedRoutes
import com.genflowly.activity.conversation.registerGetPinnedConversationsRoutes
import com.genflowly.activity.generation.registerGenerateTextStreamRoutes
import com.genflowly.activity.project.registerProjectRoutes
import com.genflowly.activity.search.registerSearchRoutes
import com.genflowly.di.AppScope
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ProjectMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GetConversationResponse
import com.genflowly.models.api.GetCustomerConversationsResponse
import com.genflowly.models.api.GetPinnedConversationsResponse
import com.genflowly.models.api.GetProjectsResponse
import com.genflowly.models.api.Project
import com.genflowly.models.api.SearchResponse
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import com.genflowly.service.ExchangeSideEffects
import com.genflowly.service.GenerationOrchestrator
import com.genflowly.service.ProjectService
import com.genflowly.service.UnifiedSearchService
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
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The `space` parameter over HTTP: every listing takes chat (the default) or
 * build and refuses anything else with SPACE_INVALID; a project is created in
 * the space its body names; the space refusals answer 400 with their codes;
 * GET /chat withholds a build conversation's messages from anyone but the
 * Mac app and developer keys.
 */
class SpaceRoutesTest {

    private val customerId = "CU-1"
    private val management = mockk<ConversationManagementService>()
    private val projects = mockk<ProjectService>()
    private val search = mockk<UnifiedSearchService>()
    private val conversations = mockk<ConversationService>()
    private val orchestrator = mockk<GenerationOrchestrator>()

    private val json = Json { ignoreUnknownKeys = true }

    private fun ApplicationTestBuilder.setUpRoutes() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(customerId) } }
        }
        routing {
            registerGetCustomerConversationsPaginatedRoutes(mockk(relaxed = true), management)
            registerGetPinnedConversationsRoutes(mockk(relaxed = true), management)
            registerAssignConversationProjectRoutes(mockk(relaxed = true), management)
            registerProjectRoutes(projects, mockk(relaxed = true), management)
            registerSearchRoutes(mockk(relaxed = true), search)
            registerGetConversationRoutes(mockk(relaxed = true), conversations)
            registerGenerateTextStreamRoutes(orchestrator, mockk(relaxed = true), ExchangeSideEffects(mockk(relaxed = true), mockk(relaxed = true), AppScope()))
        }
        coEvery { management.getCustomerConversationsPaginated(customerId, any(), any(), any()) } returns
            GetCustomerConversationsResponse(emptyList(), null)
        coEvery { management.getPinnedConversations(customerId, any(), any(), any()) } returns
            GetPinnedConversationsResponse(emptyList())
        coEvery { management.getProjectConversations(customerId, "PRJ1", any(), any(), any()) } returns
            GetCustomerConversationsResponse(emptyList(), null)
        coEvery { projects.getProjects(customerId, any(), any(), any()) } returns GetProjectsResponse(emptyList())
        coEvery { search.search(customerId, any(), any(), any(), any()) } returns SearchResponse(emptyList())
    }

    private suspend fun ApplicationTestBuilder.get(path: String) = client.get(path) { bearerAuth("gfy_test") }

    private suspend fun HttpResponse.error() = json.decodeFromString<ErrorResponse>(bodyAsText())

    private val listings = listOf(
        Routes.GET_CUSTOMER_CONVERSATIONS_PAGINATED,
        Routes.GET_PINNED_CONVERSATIONS,
        Routes.GET_PROJECTS,
        "${Routes.GET_PROJECT_CONVERSATIONS}?projectId=PRJ1",
        "${Routes.SEARCH}?q=tests",
    )

    private fun withSpace(path: String, space: String) = path + (if ('?' in path) "&" else "?") + "space=$space"

    private fun verifyListedIn(space: Space, times: Int) {
        coVerify(exactly = times) { management.getCustomerConversationsPaginated(customerId, any(), any(), space) }
        coVerify(exactly = times) { management.getPinnedConversations(customerId, any(), any(), space) }
        coVerify(exactly = times) { projects.getProjects(customerId, any(), any(), space) }
        coVerify(exactly = times) { management.getProjectConversations(customerId, "PRJ1", any(), any(), space) }
        coVerify(exactly = times) { search.search(customerId, any(), any(), any(), space) }
    }

    @Test
    fun `every listing is chat without a space and with space=chat`() = testApplication {
        setUpRoutes()

        for (path in listings) {
            assertEquals(HttpStatusCode.OK, get(path).status, path)
            assertEquals(HttpStatusCode.OK, get(withSpace(path, "chat")).status, path)
        }
        verifyListedIn(Space.CHAT, times = 2)
        verifyListedIn(Space.BUILD, times = 0)
    }

    @Test
    fun `every listing takes space=build`() = testApplication {
        setUpRoutes()

        for (path in listings) assertEquals(HttpStatusCode.OK, get(withSpace(path, "build")).status, path)
        verifyListedIn(Space.BUILD, times = 1)
    }

    @Test
    fun `an unknown space is refused on every listing, naming it`() = testApplication {
        setUpRoutes()

        for (path in listings) {
            val response = get(withSpace(path, "anything"))
            assertEquals(HttpStatusCode.BadRequest, response.status, path)
            val error = response.error()
            assertEquals(ConversationMessage.SPACE_INVALID.name, error.code, path)
            assertEquals(mapOf("space" to "anything"), error.params, path)
        }
        verifyListedIn(Space.CHAT, times = 0)
    }

    @Test
    fun `a project's conversations from the other space are refused`() = testApplication {
        setUpRoutes()
        coEvery { management.getProjectConversations(customerId, "PRJ-b", any(), any(), Space.CHAT) } throws
            InvalidInputException(ProjectMessage.PROJECT_NOT_IN_CONVERSATION_SPACE)

        val response = get("${Routes.GET_PROJECT_CONVERSATIONS}?projectId=PRJ-b")

        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals(ProjectMessage.PROJECT_NOT_IN_CONVERSATION_SPACE.name, response.error().code)
    }

    private suspend fun ApplicationTestBuilder.createProject(body: String) = client.post(Routes.CREATE_PROJECT) {
        bearerAuth("gfy_test")
        contentType(ContentType.Application.Json)
        setBody(body)
    }

    @Test
    fun `a project is created in the space its body names, chat by default`() = testApplication {
        setUpRoutes()
        coEvery { projects.createProject(customerId, any(), any()) } answers {
            Project("PRJ1", secondArg(), "2026-12-21T00:00:00Z", "2026-12-21T00:00:00Z", space = thirdArg())
        }

        val build = createProject("""{"name":"Tools","space":"build"}""")
        val chat = createProject("""{"name":"Trips"}""")
        val bad = createProject("""{"name":"Odd","space":"nope"}""")

        assertEquals("build", Json.parseToJsonElement(build.bodyAsText()).jsonObject["space"]?.jsonPrimitive?.content)
        assertEquals("chat", Json.parseToJsonElement(chat.bodyAsText()).jsonObject["space"]?.jsonPrimitive?.content)
        assertEquals(HttpStatusCode.BadRequest, bad.status)
        assertEquals(ConversationMessage.SPACE_INVALID.name, bad.error().code)
        coVerify(exactly = 1) { projects.createProject(customerId, "Tools", Space.BUILD) }
        coVerify(exactly = 1) { projects.createProject(customerId, "Trips", Space.CHAT) }
        coVerify(exactly = 0) { projects.createProject(customerId, "Odd", any()) }
    }

    @Test
    fun `assigning a conversation to a project of the other space is a 400`() = testApplication {
        setUpRoutes()
        coEvery { management.assignConversationToProject("conv-b", customerId, "PRJ-c") } throws
            InvalidInputException(ProjectMessage.PROJECT_NOT_IN_CONVERSATION_SPACE)

        val response = client.post("${Routes.ASSIGN_CONVERSATION_PROJECT}?conversationId=conv-b&projectId=PRJ-c") {
            bearerAuth("gfy_test")
        }

        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals(ProjectMessage.PROJECT_NOT_IN_CONVERSATION_SPACE.name, response.error().code)
    }

    @Test
    fun `a turn whose agent is in the other space is a 400 with the code`() = testApplication {
        setUpRoutes()
        coEvery {
            orchestrator.processTextGenerateStreamRequest(
                any(), any(), any(), any(), any(), any(), any(), any(), any(), any(),
                any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any()
            )
        } throws InvalidInputException(ConversationMessage.AGENT_NOT_IN_CONVERSATION_SPACE)

        val response = client.post(Routes.GENERATE_TEXT_STREAM) {
            bearerAuth("gfy_test")
            contentType(ContentType.Application.Json)
            setBody(
                """{"aiConfig":{"aiVendor":"OPENAI","model":"gpt-5.4-nano"},
                   "prompt":{"instructionId":"","instructionVersion":"","prompt":"hi"},
                   "selectedResponseId":null,"conversationId":"conv-build","client":"web"}"""
            )
        }

        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals(ConversationMessage.AGENT_NOT_IN_CONVERSATION_SPACE.name, response.error().code)
    }

    // ─── GET /chat ────────────────────────────────────────────────────────────

    private val macUserAgent get() =
        "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/142.0 Electron/39.0 GenflowlyDesktop/1.4.0 runner/${UUID.randomUUID()}"

    private fun history(withheld: Boolean) = GetConversationResponse(
        promptAndResponseList = emptyList(), title = "Fix the build", role = ShareRole.VIEW,
        space = Space.BUILD, contentWithheld = withheld
    )

    @Test
    fun `GET chat withholds a build conversation's messages from a browser, never from the Mac app`() = testApplication {
        setUpRoutes()
        coEvery { conversations.getConversationHistory("conv-b", "PUBLIC", true) } returns history(withheld = true)
        coEvery { conversations.getConversationHistory("conv-b", "PUBLIC", false) } returns history(withheld = false)

        val browser = client.get("${Routes.GET_CONVERSATION}?conversationId=conv-b") {
            header(HttpHeaders.UserAgent, "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/142.0 Safari/537.36")
        }
        val mac = client.get("${Routes.GET_CONVERSATION}?conversationId=conv-b") {
            header(HttpHeaders.UserAgent, macUserAgent)
        }

        val browserBody = Json.parseToJsonElement(browser.bodyAsText()).jsonObject
        assertEquals("true", browserBody["contentWithheld"]?.jsonPrimitive?.content)
        assertEquals("build", browserBody["space"]?.jsonPrimitive?.content)
        assertEquals("Fix the build", browserBody["title"]?.jsonPrimitive?.content)
        assertEquals("false", Json.parseToJsonElement(mac.bodyAsText()).jsonObject["contentWithheld"]?.jsonPrimitive?.content)
        coVerify(exactly = 1) { conversations.getConversationHistory("conv-b", "PUBLIC", true) }
        coVerify(exactly = 1) { conversations.getConversationHistory("conv-b", "PUBLIC", false) }
    }

    @Test
    fun `GET chat gives a developer key the whole conversation`() = testApplication {
        setUpRoutes()
        coEvery { conversations.getConversationHistory("conv-b", customerId, false) } returns history(withheld = false)

        val response = get("${Routes.GET_CONVERSATION}?conversationId=conv-b")

        assertEquals(HttpStatusCode.OK, response.status)
        assertTrue(response.bodyAsText().contains("\"contentWithheld\":false"))
        coVerify(exactly = 0) { conversations.getConversationHistory(any(), any(), true) }
    }
}
