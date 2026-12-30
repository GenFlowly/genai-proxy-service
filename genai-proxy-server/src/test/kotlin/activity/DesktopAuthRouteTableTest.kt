package com.genflowly.activity

import com.genflowly.activity.admin.AdminGuard
import com.genflowly.configureRouting
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.plugin
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.AuthenticationRouteSelector
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.HttpMethodRouteSelector
import io.ktor.server.routing.PathSegmentConstantRouteSelector
import io.ktor.server.routing.PathSegmentParameterRouteSelector
import io.ktor.server.routing.RoutingNode
import io.ktor.server.routing.RoutingRoot
import io.ktor.server.testing.testApplication
import io.mockk.mockk
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Walks the production route table (UA-683, UA-705): the Mac app's routes (its runner, the
 * device registry and key delivery, Build sync) and the routes that make or hand out
 * credentials take an Auth0 JWT only, never a developer API key.
 */
class DesktopAuthRouteTableTest {

    private data class Leaf(val method: String, val path: String, val providers: List<List<String?>>)

    private fun leaves(node: RoutingNode, ancestors: List<RoutingNode> = emptyList()): List<Leaf> {
        val chain = ancestors + node
        val own = (node.selector as? HttpMethodRouteSelector)?.let { selector ->
            val path = "/" + chain.mapNotNull {
                when (val s = it.selector) {
                    is PathSegmentConstantRouteSelector -> s.value
                    is PathSegmentParameterRouteSelector -> "{${s.name}}"
                    else -> null
                }
            }.joinToString("/")
            listOf(Leaf(selector.method.value, path, chain.mapNotNull { (it.selector as? AuthenticationRouteSelector)?.names }))
        }.orEmpty()
        return own + node.children.flatMap { leaves(it, chain) }
    }

    @Test
    fun `the Mac app's routes and the credential routes take an Auth0 JWT only`() = testApplication {
        var routes: List<Leaf> = emptyList()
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
                desktopReleases = mockk(relaxed = true), buildSync = mockk(relaxed = true),
                devices = mockk(relaxed = true), deviceKeys = mockk(relaxed = true),
                vectorSync = mockk(relaxed = true), embeddingPath = com.genflowly.service.EmbeddingPath(byTheIndex = false), olderItems = mockk(relaxed = true), accountEmbeddingModel = mockk(relaxed = true), readableItems = mockk(relaxed = true),
            )
            routes = leaves(plugin(RoutingRoot))
        }
        startApplication()

        val jwtOnlyPrefixes = listOf(
            "/api/v1/desktop/runners", "/api/v1/devices", "/api/v1/sync/",
            "/api/v1/developer/api-keys", "/api/v1/onboard",
        )
        val covered = routes.filter { route -> jwtOnlyPrefixes.any { route.path.startsWith(it) } }
        val names = covered.map { "${it.method} ${it.path}" }.toSet()
        listOf(
            "POST /api/v1/devices",
            "GET /api/v1/devices",
            "POST /api/v1/devices/{deviceId}/revoke",
            "GET /api/v1/devices/{deviceId}/audit",
            "GET /api/v1/devices/{deviceId}/keys",
            "POST /api/v1/devices/{deviceId}/challenge",
            "POST /api/v1/sync/build",
            "POST /api/v1/sync/blobs",
            "POST /api/v1/developer/api-keys",
            "POST /api/v1/onboard",
        ).forEach { assertTrue(it in names, "$it missing from $names") }
        assertTrue(covered.any { it.path.startsWith("/api/v1/desktop/runners") }, "no runner route found")

        val notJwtOnly = covered.filter { it.providers.isEmpty() || it.providers.any { names -> names != listOf("auth0") } }
        assertEquals(emptyList(), notJwtOnly.map { "${it.method} ${it.path} ${it.providers}" })
    }
}
