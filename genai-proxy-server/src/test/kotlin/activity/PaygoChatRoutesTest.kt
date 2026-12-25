package com.genflowly.activity

import com.genflowly.Routes
import com.genflowly.activity.generation.registerGenerateTextRoutes
import com.genflowly.activity.generation.registerGenerateTextStreamRoutes
import com.genflowly.di.AppScope
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.CustomerAccount
import com.genflowly.providers.KMSProvider
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.SystemApiKeysRepository
import com.genflowly.service.ChatKeyResolver
import com.genflowly.service.ConversationService
import com.genflowly.service.CustomerAccountCache
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.GenerationOrchestrator
import com.genflowly.service.PlatformKeyPool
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
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The chat routes for a turn with no key to run on: a PAYGO customer with
 * no platform key for their tier gets 503 NO_PLATFORM_KEY before anything is
 * saved; a BYOK customer without a key keeps the 400 it always got, unless
 * the request came on the admin panel's token, whose own account runs on any
 * platform key.
 */
class PaygoChatRoutesTest {

    private val credentials = mockk<CustomerCredentialsService>()
    private val profiles = mockk<CustomerProfileRepository>()
    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val keysTable = mockk<SystemApiKeysRepository>()
    private val pool = PlatformKeyPool(keysTable, AppScope())
    private fun orchestrator(paygoEnabled: Boolean) = GenerationOrchestrator(
        credentials, mockk(relaxed = true), conversationService, mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), AppScope(),
        mockk(relaxed = true), mockk(relaxed = true), entitlementServiceWith(),
        chatKeys = ChatKeyResolver(credentials, CustomerAccountCache(profiles, paygoEnabled = paygoEnabled), pool),
    )

    init {
        coEvery { credentials.hasCustomerApiKey(any(), any()) } returns false
        coEvery { profiles.getAccount(FREE) } returns CustomerAccount(AccountClass.PAYGO, AccountTier.FREE)
        coEvery { profiles.getAccount(BYOK) } returns CustomerAccount(AccountClass.BYOK, null)
        coEvery { keysTable.queryKind(any()) } returns emptyList()
        runBlocking { pool.refresh() }
    }

    private val streamBody = """
        {"aiConfig":{"aiVendor":"OPENAI","model":"gpt-5"},
         "prompt":{"instructionId":"","instructionVersion":"","prompt":"Hello"},
         "selectedResponseId":null,"conversationId":null,"client":"web"}
    """.trimIndent()
    private val batchBody = streamBody.replace(
        """"aiConfig":{"aiVendor":"OPENAI","model":"gpt-5"}""", """"aiConfig":[{"aiVendor":"OPENAI","model":"gpt-5"}]"""
    )

    /** The status and code each chat route answers [customerId] with. */
    private fun answers(customerId: String, adminPanel: Boolean = false, paygoEnabled: Boolean = true): List<Pair<HttpStatusCode, String?>> {
        val orchestrator = orchestrator(paygoEnabled)
        val profileService = mockk<CustomerProfileService>(relaxed = true)
        every { profileService.isAdminPanelToken(any()) } returns adminPanel
        val out = mutableListOf<Pair<HttpStatusCode, String?>>()
        testApplication {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("apiKey") { authenticate { ApiKeyPrincipal(customerId) } }
                bearer("auth0") { authenticate { null } }
            }
            routing {
                registerGenerateTextStreamRoutes(orchestrator, profileService, mockk(relaxed = true))
                registerGenerateTextRoutes(orchestrator, profileService, mockk(relaxed = true))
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
        return out
    }

    @Test
    fun `a PAYGO turn with no platform key is 503 NO_PLATFORM_KEY and nothing is saved`() {
        assertEquals(List(2) { HttpStatusCode.ServiceUnavailable to "NO_PLATFORM_KEY" }, answers(FREE))
        coVerify(exactly = 0) { conversationService.resolveWritableConversationId(any(), any(), any(), any(), any()) }
        coVerify(exactly = 0) { conversationService.addMessageInConversation(any()) }
    }

    @Test
    fun `a BYOK turn without a key is still 400 GENERATION_API_KEY_NOT_FOUND`() {
        assertEquals(List(2) { HttpStatusCode.BadRequest to "GENERATION_API_KEY_NOT_FOUND" }, answers(BYOK))
    }

    @Test
    fun `with PAYGO off a PAYGO turn without a key gets the BYOK 400, with no class read`() {
        assertEquals(List(2) { HttpStatusCode.BadRequest to "GENERATION_API_KEY_NOT_FOUND" }, answers(FREE, paygoEnabled = false))
        assertEquals(List(2) { HttpStatusCode.ServiceUnavailable to "NO_PLATFORM_KEY" }, answers(BYOK, adminPanel = true, paygoEnabled = false))
        coVerify(exactly = 0) { profiles.getAccount(any()) }
    }

    @Test
    fun `a FREE turn whose caps can't be checked is 503 with Retry-After and never runs (UA-720)`() {
        val counters = mockk<com.genflowly.repository.PaygoCapRepository>()
        coEvery { counters.getCounters(any(), any()) } throws IllegalStateException("throttled")
        coEvery { counters.getLimits() } returns null
        val accounts = CustomerAccountCache(profiles, paygoEnabled = true)
        val orchestrator = GenerationOrchestrator(
            credentials, mockk(relaxed = true), conversationService, mockk(relaxed = true), mockk(relaxed = true),
            mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), AppScope(),
            mockk(relaxed = true), mockk(relaxed = true), entitlementServiceWith(),
            paygoCaps = com.genflowly.service.PaygoCapService(counters, accounts),
            chatKeys = ChatKeyResolver(credentials, accounts, pool),
        )
        testApplication {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("apiKey") { authenticate { ApiKeyPrincipal(FREE) } }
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
                assertEquals(HttpStatusCode.ServiceUnavailable, response.status, route)
                assertEquals("30", response.headers[io.ktor.http.HttpHeaders.RetryAfter])
                assertEquals("PAYGO_CAP_CHECK_UNAVAILABLE", Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content)
            }
        }
        coVerify(exactly = 0) { conversationService.addMessageInConversation(any()) }
    }

    @Test
    fun `the admin panel's own account goes to the pool whatever its class`() {
        assertEquals(List(2) { HttpStatusCode.ServiceUnavailable to "NO_PLATFORM_KEY" }, answers(BYOK, adminPanel = true))
    }

    private companion object {
        const val FREE = "CU-free"
        const val BYOK = "CU-byok"
    }
}
