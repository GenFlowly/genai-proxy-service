package com.genflowly.activity.admin

import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_ID
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_SUB
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_WEB_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.PANEL_ORIGIN
import com.genflowly.activity.agent.registerUpdateAgentRoutes
import com.genflowly.config.AppConfig
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.NewAgentNode
import com.genflowly.repository.AdminAuditLogRepository
import com.genflowly.service.AdminAuditService
import com.genflowly.service.AgentSpecFixture
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.header
import io.ktor.client.request.put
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
import io.mockk.mockk
import java.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * PUT /api/v1/agents/{graphId} on a System agent (UA-680): only an admin signed in to the
 * admin panel passes, by the same guard as /api/v1/admin, and the edit is written to the
 * admin audit log. A web-app token, a developer API key, or an admin whose email Auth0
 * didn't verify is refused and changes nothing.
 */
class SystemAgentPublicRouteTest {

    private val world = AdminTestWorld(rateLimiter = AdminRateLimiter(6_000, 1_000))
    private val fixture = AgentSpecFixture()
    private val now = Instant.parse("2026-12-25T09:00:00Z")
    private val auditRepo = mockk<AdminAuditLogRepository>()
    private val audited = mutableListOf<AdminAuditEntry>()
    private val audit = AdminAuditService(auditRepo, CoroutineScope(Dispatchers.Unconfined)) { now }

    init {
        coEvery { auditRepo.put(any(), any()) } answers { audited += firstArg<AdminAuditEntry>() }
    }

    private fun ApplicationTestBuilder.setUp(guard: AdminGuard = AdminGuard(world.profiles, world.appConfig, AdminRateLimiter(6_000, 1_000), audit)) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { credential -> world.tokens[credential.token] } }
            bearer("apiKey") { authenticate { credential -> if (credential.token.startsWith("gfy_")) ApiKeyPrincipal(ADMIN_ID) else null } }
        }
        routing { registerUpdateAgentRoutes(fixture.graphService, world.profiles, guard) }
    }

    private fun systemAgent() = runBlocking {
        fixture.graphService.createGraphAgent(
            "System",
            CreateGraphAgentRequest(
                name = "Default", maxIterations = 3, entryPoint = "a", isDefault = false,
                edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
                nodes = listOf(
                    NewAgentNode(tempId = "a", nodeType = "RESPONSE_GENERATOR", name = "Write",
                        config = """{"output_key":"generated_response","input_template":"{original_query}"}"""),
                ),
            ),
        )
    }

    private suspend fun ApplicationTestBuilder.rename(graphId: String, token: String, name: String = "Hijacked"): HttpResponse =
        client.put("/api/v1/agents/$graphId") {
            bearerAuth(token)
            header(HttpHeaders.Origin, PANEL_ORIGIN)
            contentType(ContentType.Application.Json)
            setBody("""{"name":"$name"}""")
        }

    private suspend fun HttpResponse.code(): String? = Json.parseToJsonElement(bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content

    @Test
    fun `an admin's web-app token can't edit a System agent`() = testApplication {
        setUp()
        val system = systemAgent()

        val response = rename(system.graphId, ADMIN_WEB_TOKEN)

        assertEquals(HttpStatusCode.Forbidden to "AGENT_SYSTEM_READ_ONLY", response.status to response.code())
        assertEquals("Default", fixture.graphService.getAgent("CU-ANYONE", system.graphId).name)
        assertEquals(emptyList(), audited)
    }

    @Test
    fun `a developer API key can't edit a System agent`() = testApplication {
        setUp()
        val system = systemAgent()

        val response = rename(system.graphId, "gfy_" + "k".repeat(40))

        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("Default", fixture.graphService.getAgent("CU-ANYONE", system.graphId).name)
        assertEquals(emptyList(), audited)
    }

    @Test
    fun `an admin-panel admin whose email Auth0 didn't verify can't edit a System agent`() = testApplication {
        coEvery { world.profileRepo.getAuthProfile(ADMIN_SUB, AppConfig.CLIENT_ADMIN_PANEL) } returns
            AdminTestWorld.profile(ADMIN_ID, AdminTestWorld.ADMIN_EMAIL, emailVerified = false)
        setUp()
        val system = systemAgent()

        assertEquals(HttpStatusCode.Forbidden, rename(system.graphId, ADMIN_TOKEN).status)
        assertEquals("Default", fixture.graphService.getAgent("CU-ANYONE", system.graphId).name)
    }

    @Test
    fun `without an audit log nobody edits a System agent`() = testApplication {
        setUp(AdminGuard(world.profiles, world.appConfig, AdminRateLimiter(6_000, 1_000), audit = null))
        val system = systemAgent()

        assertEquals(HttpStatusCode.Forbidden, rename(system.graphId, ADMIN_TOKEN).status)
    }

    @Test
    fun `an admin signed in to the admin panel edits a System agent and the edit is audited`() = testApplication {
        setUp()
        val system = systemAgent()

        val response = rename(system.graphId, ADMIN_TOKEN, name = "Default v2")

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        assertEquals("Default v2", fixture.graphService.getAgent("CU-ANYONE", system.graphId).name)
        val entry = audited.single()
        assertEquals(
            listOf(ADMIN_ID, "PUT", "/api/v1/agents/{graphId}", system.graphId, "ok"),
            listOf(entry.adminCustomerId, entry.method, entry.route, entry.targetId, entry.outcome),
        )
        assertEquals(AdminAuditService.redactedBodyHash("""{"name":"Default v2"}""".toByteArray()), assertNotNull(entry.bodySha256))
    }

    @Test
    fun `a customer's edit of its own agent needs no admin and writes no audit row`() = testApplication {
        setUp()
        val own = runBlocking {
            fixture.graphService.createGraphAgent(
                "CU-ADMIN-WEB",
                CreateGraphAgentRequest(
                    name = "Mine", maxIterations = 3, entryPoint = "a", isDefault = false,
                    edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
                    nodes = listOf(NewAgentNode(tempId = "a", nodeType = "RESPONSE_GENERATOR", name = "Write",
                        config = """{"output_key":"generated_response","input_template":"{original_query}"}""")),
                ),
            )
        }

        val response = rename(own.graphId, ADMIN_WEB_TOKEN, name = "Still mine")

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        assertTrue(audited.isEmpty())
    }
}
