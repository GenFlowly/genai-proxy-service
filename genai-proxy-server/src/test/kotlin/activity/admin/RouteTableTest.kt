package com.genflowly.activity.admin

import com.genflowly.configureRouting
import io.github.smiley4.ktoropenapi.DocumentedRouteSelector
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.plugin
import io.ktor.server.auth.Authentication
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
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Walks the production route table: every /api/v1/admin route is hidden from
 * the public OpenAPI spec and sits behind the admin guard.
 */
class RouteTableTest {

    private data class Leaf(val method: String, val path: String, val ancestors: List<RoutingNode>)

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
            listOf(Leaf(selector.method.value, path, chain))
        }.orEmpty()
        return own + node.children.flatMap { leaves(it, chain) }
    }

    @Test
    fun `every admin route is hidden from the OpenAPI spec and guarded`() = testApplication {
        var adminRoutes: List<Leaf> = emptyList()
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
                customerAccounts = mockk(relaxed = true), paygoCaps = mockk(relaxed = true),
                customerUsage = mockk(relaxed = true), customerIndex = mockk(relaxed = true), olderItems = mockk(relaxed = true),
            )
            adminRoutes = leaves(plugin(RoutingRoot)).filter { it.path.startsWith("/api/v1/admin") }
        }
        startApplication()

        val names = adminRoutes.map { "${it.method} ${it.path}" }.toSet()
        listOf(
            "GET /api/v1/admin/system-api-keys",
            "POST /api/v1/admin/system-api-keys",
            "GET /api/v1/admin/system-api-keys/models",
            "PATCH /api/v1/admin/system-api-keys/{keyId}",
            "POST /api/v1/admin/system-api-keys/{keyId}/validate",
            "POST /api/v1/admin/system-api-keys/{keyId}/rotate",
            "POST /api/v1/admin/system-api-keys/{keyId}/retire",
            "GET /api/v1/admin/system-api-keys/{keyId}/usage",
            "GET /api/v1/admin/audit",
            "GET /api/v1/admin/reports",
            "POST /api/v1/admin/memories/migrate-history",
            "PUT /api/v1/admin/default-graph",
            "GET /api/v1/admin/agents/{graphId}/versions",
            "GET /api/v1/admin/agents/{graphId}/versions/{version}",
            "GET /api/v1/admin/agents/{graphId}/draft",
            "PUT /api/v1/admin/agents/{graphId}/draft",
            "DELETE /api/v1/admin/agents/{graphId}/draft",
            "POST /api/v1/admin/agents/{graphId}/commit",
            "POST /api/v1/admin/agents/{graphId}/restore",
            "GET /api/v1/admin/helpers",
            "POST /api/v1/admin/helpers",
            "PUT /api/v1/admin/helpers/{helperId}",
            "DELETE /api/v1/admin/helpers/{helperId}",
            "GET /api/v1/admin/customers/lookup",
            "GET /api/v1/admin/customers/usage",
            "GET /api/v1/admin/customers/usage.csv",
            "PATCH /api/v1/admin/customers",
            "GET /api/v1/admin/customers/{targetCustomerId}/index",
            "POST /api/v1/admin/customers/{targetCustomerId}/index/reindex",
            "GET /api/v1/admin/paygo-limits",
            "PUT /api/v1/admin/paygo-limits",
            "GET /api/v1/admin/vendor-allowlist",
            "PUT /api/v1/admin/vendor-allowlist",
            "GET /api/v1/admin/vendor-allowlist/models",
            "POST /api/v1/admin/model-catalog/refresh",
        ).forEach { assertTrue(it in names, "$it missing from $names") }
        listOf(
            "POST /api/v1/admin/system-api-keys/config",
            "DELETE /api/v1/admin/system-api-keys/{aiVendor}",
        ).forEach { assertFalse(it in names, "$it is still routed") }

        val unhidden = adminRoutes.filter { route ->
            route.ancestors.mapNotNull { it.selector as? DocumentedRouteSelector }.none { it.documentation.hidden }
        }
        val unguarded = adminRoutes.filter { route -> route.ancestors.none { it.selector is AdminRouteSelector } }
        assertEquals(emptyList(), unhidden.map { "${it.method} ${it.path}" }, "admin routes in the public spec")
        assertEquals(emptyList(), unguarded.map { "${it.method} ${it.path}" }, "admin routes without the guard")
    }
}
