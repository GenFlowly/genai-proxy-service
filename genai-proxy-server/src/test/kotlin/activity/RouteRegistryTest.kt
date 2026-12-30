package com.genflowly.activity

import com.genflowly.activity.admin.AdminGuard
import com.genflowly.config.AppConfig
import com.genflowly.config.ServingConfig
import com.genflowly.configureRouting
import io.ktor.client.request.get
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.plugin
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.AuthenticationRouteSelector
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.HttpMethodRouteSelector
import io.ktor.server.routing.PathSegmentConstantRouteSelector
import io.ktor.server.routing.PathSegmentParameterRouteSelector
import io.ktor.server.routing.PathSegmentTailcardRouteSelector
import io.ktor.server.routing.RoutingNode
import io.ktor.server.routing.RoutingRoot
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.every
import io.mockk.mockk
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Walks the production route table (AGENTS.md rule 2): every route sits under `authenticate(...)`
 * (which `adminRoutes` and `desktopRunnerRoutes` wrap) unless it is one of the public routes
 * listed in genai-proxy-server/AGENTS.md, and the optional-auth registrations are exactly the
 * listed ones. A new public route fails here until it is added to that table and to [publicRoutes].
 */
class RouteRegistryTest {

    private data class Leaf(val method: String, val path: String, val authenticated: Boolean)

    private fun leaves(node: RoutingNode, ancestors: List<RoutingNode> = emptyList()): List<Leaf> {
        val chain = ancestors + node
        val own = (node.selector as? HttpMethodRouteSelector)?.let { selector ->
            val path = "/" + chain.mapNotNull {
                when (val s = it.selector) {
                    is PathSegmentConstantRouteSelector -> s.value
                    is PathSegmentParameterRouteSelector -> "{${s.name}}"
                    is PathSegmentTailcardRouteSelector -> "{${s.name}...}"
                    else -> null
                }
            }.joinToString("/")
            listOf(Leaf(selector.method.value, path, chain.any { it.selector is AuthenticationRouteSelector }))
        }.orEmpty()
        return own + node.children.flatMap { leaves(it, chain) }
    }

    /** genai-proxy-server/AGENTS.md, "Public routes": the routes that answer without a credential. */
    private val publicRoutes = setOf(
        "GET /",
        "GET /health",
        "GET /api.json",
        "GET /swagger",
        "GET /swagger/{filename}",
        "GET /swagger/swagger-initializer.js",
        "GET /docs",
        "GET /api/v1/desktop/releases",
        "GET /api/v1/desktop/releases/download",
    )

    /** The registrations under `authenticate(..., optional = true)`, also listed in that table. */
    private val optionalAuthFiles = setOf(
        "activity/conversation/GetConversationActivity.kt",
        "activity/conversation/GetConversationMetaActivity.kt",
        "activity/instruction/GetCustomerInstructionListActivity.kt",
        "activity/instruction/GetRecentInstructionsActivity.kt",
    )

    private fun productionRoutes(docs: Boolean, probe: suspend ApplicationTestBuilder.() -> Unit = {}): List<Leaf> {
        var routes: List<Leaf> = emptyList()
        testApplication {
            install(ContentNegotiation) { json() }
            install(io.ktor.server.websocket.WebSockets)
            install(Authentication) {
                bearer("auth0") { authenticate { null } }
                bearer("apiKey") { authenticate { null } }
            }
            application {
                val appConfig = mockk<AppConfig>(relaxed = true)
                every { appConfig.serving } returns ServingConfig(apiDocsEnabled = docs)
                every { appConfig.syncBlobUrlSeconds } returns 900L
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
                    mockk(relaxed = true), appConfig, mockk(relaxed = true),
                    mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
                    codingAudit = mockk(relaxed = true), localMcpServers = mockk(relaxed = true),
                    adminGuard = guard, cacheVersionService = mockk(relaxed = true),
                    customerAccounts = mockk(relaxed = true), paygoCaps = mockk(relaxed = true),
                    customerUsage = mockk(relaxed = true), desktopReleases = mockk(relaxed = true),
                    buildSync = mockk(relaxed = true), devices = mockk(relaxed = true), deviceKeys = mockk(relaxed = true),
                    vectorSync = mockk(relaxed = true), embeddingPath = com.genflowly.service.EmbeddingPath(byTheIndex = false), olderItems = mockk(relaxed = true), accountEmbeddingModel = mockk(relaxed = true), readableItems = mockk(relaxed = true),
                    partService = mockk(relaxed = true), engineRelay = mockk(relaxed = true),
                )
                routes = leaves(plugin(RoutingRoot))
            }
            startApplication()
            probe()
        }
        return routes
    }

    @Test
    fun `every route but the listed public ones requires a credential`() {
        val routes = productionRoutes(docs = true)
        assertTrue(routes.size > 150, "only ${routes.size} routes found")
        val unauthenticated = routes.filterNot { it.authenticated }.map { "${it.method} ${it.path}" }.toSet()
        assertEquals(emptySet(), unauthenticated - publicRoutes, "routes answering without a credential")
        assertTrue("GET /api/v1/desktop/releases" in unauthenticated, "public routes: $unauthenticated")
    }

    @Test
    fun `no route serves notes`() {
        val paths = productionRoutes(docs = false).map { it.path }
        assertEquals(emptyList(), paths.filter { "notes" in it.split('/') })
    }

    @Test
    fun `the docs routes are gone when docs are off`() {
        val statuses = mutableMapOf<String, HttpStatusCode>()
        val names = productionRoutes(docs = false) {
            listOf("/docs", "/api.json", "/swagger", "/swagger/index.html").forEach { statuses[it] = client.get(it).status }
        }.map { "${it.method} ${it.path}" }.toSet()
        listOf("GET /api.json", "GET /swagger", "GET /docs").forEach { assertTrue(it !in names, "$it is routed") }
        assertEquals(setOf(HttpStatusCode.NotFound), statuses.values.toSet(), "statuses: $statuses")
    }

    @Test
    fun `optional authentication is used only by the listed registrations`() {
        val root = File("src/main/kotlin")
        val optional = root.walkTopDown()
            .filter { it.isFile && it.extension == "kt" }
            .filter { Regex("""optional\s*=\s*true""").containsMatchIn(it.readText().replace(Regex("""(?m)^\s*\*.*$"""), "")) }
            .map { it.relativeTo(root).path }
            .toSet()
        assertEquals(optionalAuthFiles, optional)
        val unmarked = optionalAuthFiles.filterNot { "@PublicRoute(" in File(root, it).readText() }
        assertEquals(emptyList(), unmarked, "optional-auth registrations without @PublicRoute")
    }
}
