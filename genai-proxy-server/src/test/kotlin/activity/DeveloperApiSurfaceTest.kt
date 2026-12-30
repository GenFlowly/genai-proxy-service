package com.genflowly.activity

import com.genflowly.activity.admin.AdminGuard
import com.genflowly.configureRouting
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.utils.DEVELOPER_API_ROUTES
import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.activity.versioning.registerVersioningRoutes
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.VersioningService
import com.genflowly.utils.developerApiRouteAllowed
import com.genflowly.utils.turnRunnerId
import io.ktor.client.request.header
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.server.auth.jwt.JWTPrincipal
import io.mockk.coVerify
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.plugin
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.AuthenticationRouteSelector
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.response.respondText
import io.ktor.server.routing.HttpMethodRouteSelector
import io.ktor.server.routing.PathSegmentConstantRouteSelector
import io.ktor.server.routing.PathSegmentParameterRouteSelector
import io.ktor.server.routing.RoutingNode
import io.ktor.server.routing.RoutingRoot
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.mockk
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * A developer API key is accepted on an allowlist (UA-705): DEVELOPER_API_ROUTES, the API's
 * data plane. This walks the production route table and fails when a route outside the list
 * accepts the "apiKey" provider, or a listed route no longer does; and the provider itself
 * refuses a key on any route the list doesn't name, whatever the route declares.
 */
class DeveloperApiSurfaceTest {

    /** Every endpoint: a method node, or a WebSocket handler (a leaf under no method node, which Ktor serves on GET). */
    private fun leaves(node: RoutingNode, ancestors: List<RoutingNode> = emptyList()): List<Pair<String, List<List<String?>>>> {
        val chain = ancestors + node
        val method = (node.selector as? HttpMethodRouteSelector)?.method?.value
            ?: "GET".takeIf { node.children.isEmpty() && chain.none { it.selector is HttpMethodRouteSelector } }
        val own = method?.let {
            val path = "/" + chain.mapNotNull {
                when (val s = it.selector) {
                    is PathSegmentConstantRouteSelector -> s.value
                    is PathSegmentParameterRouteSelector -> "{${s.name}}"
                    else -> null
                }
            }.joinToString("/")
            listOf("$it $path" to chain.mapNotNull { (it.selector as? AuthenticationRouteSelector)?.names })
        }.orEmpty()
        return own + node.children.flatMap { leaves(it, chain) }
    }

    @Test
    fun `exactly the allowlisted routes accept a developer API key`() = testApplication {
        var routes: List<Pair<String, List<List<String?>>>> = emptyList()
        install(ContentNegotiation) { json() }
        install(io.ktor.server.websocket.WebSockets)
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { null } }
        }
        application {
            val guard = AdminGuard(mockk(relaxed = true), mockk(relaxed = true), audit = mockk(relaxed = true))
            configureRouting(
                mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                mockk(relaxed = true), guard, mockk(relaxed = true),
                customerAccounts = mockk(relaxed = true), paygoCaps = mockk(relaxed = true), customerUsage = mockk(relaxed = true),
                desktopReleases = mockk(relaxed = true), buildSync = mockk(relaxed = true),
                devices = mockk(relaxed = true), deviceKeys = mockk(relaxed = true),
                vectorSync = mockk(relaxed = true), embeddingPath = com.genflowly.service.EmbeddingPath(byTheIndex = false), olderItems = mockk(relaxed = true), accountEmbeddingModel = mockk(relaxed = true), readableItems = mockk(relaxed = true),
                partService = mockk(relaxed = true), engineRelay = mockk(relaxed = true),
            )
            routes = leaves(plugin(RoutingRoot))
        }
        startApplication()

        val acceptingKeys = routes.filter { (_, providers) -> providers.any { "apiKey" in it } }.map { it.first }.toSortedSet()
        assertEquals(DEVELOPER_API_ROUTES.toSortedSet(), acceptingKeys)
    }

    @Test
    fun `the provider refuses a key on a route the list doesn't name, even one that declares it`() = testApplication {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("apiKey") {
                authenticate { credential -> if (developerApiRouteAllowed()) ApiKeyPrincipal(credential.token) else null }
            }
        }
        routing {
            authenticate("apiKey") {
                get("/api/v1/store-api-key") { call.respondText("stored") }
                get("/api/v1/conversations") { call.respondText("listed") }
            }
        }

        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/store-api-key") { bearerAuth("CU-A") }.status)
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/conversations") { bearerAuth("CU-A") }.status)
    }

    @Test
    fun `a developer key never sends a chat turn's coding steps to a Mac, a signed-in Mac app does`() = testApplication {
        val runner = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
        install(Authentication) {
            bearer("auth0") {
                authenticate { credential ->
                    credential.token.takeUnless { it.startsWith("gfy_") }?.let {
                        JWTPrincipal(JWT.decode(JWT.create().withSubject(it).sign(Algorithm.none())))
                    }
                }
            }
            bearer("apiKey") { authenticate { credential -> credential.token.takeIf { it.startsWith("gfy_") }?.let { ApiKeyPrincipal("CU-A", "K1") } } }
        }
        routing {
            authenticate("auth0", "apiKey") {
                get("/turn") { call.respondText(call.turnRunnerId() ?: "none") }
            }
        }
        val agent = "GenflowlyDesktop/0.4.0 runner/$runner"

        assertEquals("none", client.get("/turn") { bearerAuth("gfy_" + "k".repeat(40)); header(HttpHeaders.UserAgent, agent) }.bodyAsText())
        assertEquals(runner, client.get("/turn") { bearerAuth("ada-sub"); header(HttpHeaders.UserAgent, agent) }.bodyAsText())
    }

    @Test
    fun `a developer key can't read or change memories through their versions`() = testApplication {
        val versioning = mockk<VersioningService>(relaxed = true)
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal("CU-A", "K1") } }
        }
        routing { registerVersioningRoutes(versioning, mockk<CustomerProfileService>(relaxed = true)) }

        val memory = client.get("/api/v1/versioning/memories/M1/versions") { bearerAuth("gfy_" + "k".repeat(40)) }
        assertEquals(HttpStatusCode.Forbidden, memory.status)
        coVerify(exactly = 0) { versioning.history(any(), any(), any(), any(), any()) }
    }
}
