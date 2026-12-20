package com.genflowly.activity.admin

import com.genflowly.models.SystemApiKeyListResponse
import ch.qos.logback.classic.Level
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.classic.spi.ThrowableProxyUtil
import ch.qos.logback.core.read.ListAppender
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_ID
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_SUB
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_UNKNOWN_CLIENT_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_WEB_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.PANEL_ORIGIN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.config.AppConfig
import com.genflowly.models.SystemApiKeyView
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.observability.Metrics
import com.genflowly.service.AIModelsService
import com.genflowly.service.ModelCatalogService
import com.genflowly.service.SystemApiKeyService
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
import io.ktor.http.content.OutgoingContent
import io.ktor.http.contentType
import io.ktor.server.request.ApplicationReceivePipeline
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.ktor.utils.io.ByteWriteChannel
import io.ktor.utils.io.writeFully
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import org.slf4j.LoggerFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The admin guard on a real admin route (the system API keys): who gets
 * through, what everyone else gets, and what it costs.
 */
class AdminGuardRoutesTest {

    private val systemKeys = mockk<SystemApiKeyService>()
    private val aiModels = mockk<AIModelsService>(relaxed = true)
    private val catalog = mockk<ModelCatalogService>(relaxed = true)
    private val receives = AtomicInteger()

    init {
        coEvery { systemKeys.listKeys(any()) } returns SystemApiKeyListResponse(emptyList())
        every { systemKeys.usageWindow() } returns 0L
    }

    private fun ApplicationTestBuilder.setUp(world: AdminTestWorld = AdminTestWorld()) {
        with(world) { installServerBasics() }
        application {
            receivePipeline.intercept(ApplicationReceivePipeline.Before) { receives.incrementAndGet() }
        }
        routing { registerSystemVendorApiKeysRoutes(systemKeys, aiModels, catalog, world.guard, mockk(relaxed = true)) }
    }

    private suspend fun ApplicationTestBuilder.listKeys(token: String?, origin: String? = null): HttpResponse =
        client.get("/api/v1/admin/system-api-keys") {
            token?.let { bearerAuth(it) }
            origin?.let { header(HttpHeaders.Origin, it) }
        }

    private suspend fun HttpResponse.code(): String? =
        Regex("\"code\":\"([A-Z_]+)\"").find(bodyAsText())?.groupValues?.get(1)

    @Test
    fun `an admin on the admin panel gets through`() = testApplication {
        setUp()
        val response = listKeys(ADMIN_TOKEN, origin = PANEL_ORIGIN)
        assertEquals(HttpStatusCode.OK, response.status)
        coVerify(exactly = 1) { systemKeys.listKeys(any()) }
    }

    @Test
    fun `no token is 401 and the route never runs`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Unauthorized, listKeys(null).status)
        assertEquals(HttpStatusCode.Unauthorized, listKeys("forged").status)
        coVerify(exactly = 0) { systemKeys.listKeys(any()) }
    }

    @Test
    fun `a signed-in customer who is not on the allowlist gets 403`() = testApplication {
        setUp()
        val response = listKeys(USER_TOKEN)
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("ADMIN_ACCESS_REQUIRED", response.code())
        coVerify(exactly = 0) { systemKeys.listKeys(any()) }
    }

    @Test
    fun `the admin's own web-app token is refused before any profile read`() = testApplication {
        val world = AdminTestWorld()
        setUp(world)

        val webApp = listKeys(ADMIN_WEB_TOKEN)
        val unknownApp = listKeys(ADMIN_UNKNOWN_CLIENT_TOKEN)

        assertEquals(HttpStatusCode.Forbidden, webApp.status)
        assertEquals("ADMIN_CLIENT_NOT_ALLOWED", webApp.code())
        assertEquals(HttpStatusCode.Forbidden, unknownApp.status)
        assertEquals("ADMIN_CLIENT_NOT_ALLOWED", unknownApp.code())
        coVerify(exactly = 0) { world.profileRepo.getAuthProfile(any(), any()) }
        coVerify(exactly = 0) { world.profileRepo.queryCustomerProfileBySub(any()) }
    }

    @Test
    fun `no admin-panel client configured refuses everyone`() = testApplication {
        setUp(AdminTestWorld(adminPanelClientIds = emptySet()))
        val response = listKeys(ADMIN_TOKEN)
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("ADMIN_CLIENT_NOT_ALLOWED", response.code())
    }

    @Test
    fun `an empty admin allowlist refuses everyone`() = testApplication {
        setUp(AdminTestWorld(adminEmails = emptySet()))
        val response = listKeys(ADMIN_TOKEN)
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("ADMIN_ACCESS_REQUIRED", response.code())
    }

    @Test
    fun `a missing profile is not remembered, so a just-onboarded admin gets in on the next request`() = testApplication {
        val world = AdminTestWorld()
        coEvery { world.profileRepo.getAuthProfile(ADMIN_SUB, AppConfig.CLIENT_ADMIN_PANEL) } returnsMany listOf(
            null, AdminTestWorld.profile(ADMIN_ID, AdminTestWorld.ADMIN_EMAIL)
        )
        setUp(world)

        val before = listKeys(ADMIN_TOKEN)
        val after = listKeys(ADMIN_TOKEN)

        assertEquals(HttpStatusCode.Forbidden, before.status)
        assertEquals("CUSTOMER_PROFILE_NOT_FOUND", before.code())
        assertEquals(HttpStatusCode.OK, after.status)
    }

    @Test
    fun `a page from another site is refused even with an admin token`() = testApplication {
        setUp()
        val response = listKeys(ADMIN_TOKEN, origin = "https://evil.example")
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("ADMIN_ORIGIN_NOT_ALLOWED", response.code())
        coVerify(exactly = 0) { systemKeys.listKeys(any()) }
    }

    @Test
    fun `past the burst an admin gets 429 with Retry-After, and gets through once a token refills`() = testApplication {
        var now = 0L
        setUp(AdminTestWorld(rateLimiter = AdminRateLimiter(perMinute = 60, burst = 10, nanoTime = { now })))

        repeat(10) { assertEquals(HttpStatusCode.OK, listKeys(ADMIN_TOKEN).status) }
        val limited = listKeys(ADMIN_TOKEN)

        assertEquals(HttpStatusCode.TooManyRequests, limited.status)
        assertEquals("1", limited.headers[HttpHeaders.RetryAfter])
        assertEquals("ADMIN_RATE_LIMITED", limited.code())
        assertTrue(limited.bodyAsText().contains("\"seconds\":\"1\""), limited.bodyAsText())
        coVerify(exactly = 10) { systemKeys.listKeys(any()) }

        now += 1_000_000_000L
        assertEquals(HttpStatusCode.OK, listKeys(ADMIN_TOKEN).status)
    }

    @Test
    fun `a non-admin's 10 MB body is refused with 403 without being read`() = testApplication {
        setUp()
        val written = AtomicLong()
        val tenMegabytes = 10L * 1024 * 1024
        val body = object : OutgoingContent.WriteChannelContent() {
            override val contentType = ContentType.Application.Json
            override val contentLength = tenMegabytes
            override suspend fun writeTo(channel: ByteWriteChannel) {
                val chunk = ByteArray(64 * 1024) { 'a'.code.toByte() }
                repeat((tenMegabytes / chunk.size).toInt()) {
                    channel.writeFully(chunk)
                    written.addAndGet(chunk.size.toLong())
                }
            }
        }

        val response = client.post("/api/v1/admin/system-api-keys") {
            bearerAuth(USER_TOKEN)
            setBody(body)
        }

        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("ADMIN_ACCESS_REQUIRED", response.code())
        assertEquals(0, receives.get(), "the route must not have received the body")
        assertTrue(written.get() < tenMegabytes / 4, "only the transport's buffer was filled, wrote ${written.get()} bytes")
        coVerify(exactly = 0) { systemKeys.create(any(), any()) }
    }

    @Test
    fun `an admin page load reads the profile once, then serves the identity from memory`() = testApplication {
        val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)
        Metrics.init(registry, service = "test")
        val world = AdminTestWorld(rateLimiter = AdminRateLimiter(perMinute = 6_000, burst = 100))
        setUp(world)

        repeat(25) { assertEquals(HttpStatusCode.OK, listKeys(ADMIN_TOKEN).status) }

        coVerify(exactly = 1) { world.profileRepo.getAuthProfile(ADMIN_SUB, AppConfig.CLIENT_ADMIN_PANEL) }
        fun count(status: String) = registry.find("auth_identity_total")
            .tags("status", status, "source", "admin_panel").counter()?.count() ?: 0.0
        assertEquals(1.0, count("read"))
        assertEquals(24.0, count("cached"))
    }

    @Test
    fun `a key in an admin request body never reaches a log line or a response`() = testApplication {
        setUp()
        val secret = "sk-live-0123456789abcdefSECRET"
        coEvery { systemKeys.create(match { it.aiVendor == "openai" }, ADMIN_ID) } throws
            IllegalStateException("vendor rejected key $secret", RuntimeException("echo: $secret"))
        coEvery { systemKeys.create(match { it.aiVendor == "anthropic" }, ADMIN_ID) } returns SystemApiKeyView(
            keyId = "SAK0a1b2c3d4e5f", kind = SystemKeyKind.LLM, aiVendor = "anthropic", label = "anthropic-1",
            keyLast4 = "CRET", tier = SystemKeyTier.ANY, status = SystemKeyStatus.ACTIVE,
        )

        suspend fun store(token: String, json: String) = client.post("/api/v1/admin/system-api-keys") {
            bearerAuth(token)
            contentType(ContentType.Application.Json)
            setBody(json)
        }

        val responses = mutableListOf<Pair<HttpStatusCode, String>>()
        val events = captureLogs {
            listOf(
                store(ADMIN_TOKEN, """{"kind":"LLM","aiVendor":"openai","apiKey":"$secret"}"""),
                store(ADMIN_TOKEN, """{"kind":"LLM","aiVendor":"anthropic","apiKey":"$secret"}"""),
                store(ADMIN_TOKEN, """{"kind":"LLM","aiVendor":"openai","apiKey":"$secret","""),
                store(ADMIN_TOKEN, """{"kind":"LLM","aiVendor":"openai","apiKey":{"value":"$secret"}}"""),
                store(USER_TOKEN, """{"kind":"LLM","aiVendor":"openai","apiKey":"$secret"}"""),
            ).forEach { responses += it.status to it.bodyAsText() }
        }

        assertEquals(
            listOf(
                HttpStatusCode.InternalServerError, HttpStatusCode.Created, HttpStatusCode.BadRequest,
                HttpStatusCode.BadRequest, HttpStatusCode.Forbidden,
            ),
            responses.map { it.first }
        )
        responses.forEach { (_, body) -> assertFalse(secret in body, body) }
        assertTrue(events.isNotEmpty(), "the capture saw no log lines at all")
        assertTrue(events.any { it.level == Level.ERROR }, "the vendor failure was logged")
        // The test's own mocks log the arguments they were called with; only the server's logs count.
        events.filterNot { it.loggerName.startsWith("io.mockk") }.forEach { event ->
            val text = buildString {
                append(event.formattedMessage)
                event.argumentArray?.forEach { append(' ').append(it) }
                event.throwableProxy?.let { append(' ').append(ThrowableProxyUtil.asString(it)) }
                append(' ').append(event.mdcPropertyMap)
            }
            assertFalse(secret in text, "secret logged by ${event.loggerName}: $text")
        }
    }

    private suspend fun captureLogs(block: suspend () -> Unit): List<ILoggingEvent> {
        val root = LoggerFactory.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME) as ch.qos.logback.classic.Logger
        val appender = ListAppender<ILoggingEvent>().apply { start() }
        val previous = root.level
        root.level = Level.ALL
        root.addAppender(appender)
        try {
            block()
        } finally {
            root.detachAppender(appender)
            root.level = previous
        }
        return appender.list.toList()
    }
}
