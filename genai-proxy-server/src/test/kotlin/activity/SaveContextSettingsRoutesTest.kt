package com.genflowly.activity

import com.genflowly.activity.generation.registerSaveAIConfigPreferencesRoutes
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.ContextPreferences
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerProfileService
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
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** Settings › Defaults › Context saves through the preferences route; out-of-range values come back as codes. */
class SaveContextSettingsRoutesTest {

    private val profiles = mockk<CustomerProfileService>(relaxed = true)
    private val credentials = mockk<CustomerCredentialsService>(relaxed = true)

    private fun ApplicationTestBuilder.app() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal("CU-1") } }
        }
        routing { registerSaveAIConfigPreferencesRoutes(profiles, credentials) }
    }

    private suspend fun ApplicationTestBuilder.save(body: String) = client.post("/api/v1/save-ai-config") {
        bearerAuth("token")
        contentType(ContentType.Application.Json)
        setBody(body)
    }

    private fun codeOf(body: String) = Json.parseToJsonElement(body).jsonObject.getValue("code").jsonPrimitive.content

    @Test
    fun `context settings in range are saved`() = testApplication {
        app()
        coEvery { credentials.getCustomerApiKeyForVendor(AIVendor.OPENAI, "CU-1") } returns "sk-test"

        val response = save(
            """{"aiConfigPreferences":{"contextSnapshotsEnabled":false,"contextSummarizeAtPercent":50,""" +
                """"contextTurnsPerSnapshot":3,"contextSnapshotSize":"small","contextRebuildEvery":2,""" +
                """"contextSnapshotModel":{"aiVendor":"OPENAI","model":"gpt-5.4-nano"}}}"""
        )

        assertEquals(HttpStatusCode.OK, response.status)
        coVerify {
            profiles.savePreferences(
                "CU-1", null, null, null, null, null, null, null, null, null, null,
                ContextPreferences(false, 50, 3, "small", 2, AIConfig(AIVendor.OPENAI, "gpt-5.4-nano"))
            )
        }
    }

    @Test
    fun `a value out of range is refused with its code and nothing is saved`() = testApplication {
        app()

        val turns = save("""{"aiConfigPreferences":{"contextTurnsPerSnapshot":2}}""")
        assertEquals(HttpStatusCode.BadRequest, turns.status)
        assertEquals("GENERATION_CONTEXT_TURNS_PER_SNAPSHOT_INVALID", codeOf(turns.bodyAsText()))

        val size = save("""{"aiConfigPreferences":{"contextSnapshotSize":"huge"}}""")
        assertEquals("GENERATION_CONTEXT_SNAPSHOT_SIZE_INVALID", codeOf(size.bodyAsText()))

        val percent = save("""{"aiConfigPreferences":{"contextSummarizeAtPercent":99}}""")
        assertEquals("GENERATION_CONTEXT_SUMMARIZE_AT_INVALID", codeOf(percent.bodyAsText()))

        val rebuild = save("""{"aiConfigPreferences":{"contextRebuildEvery":40}}""")
        assertEquals("GENERATION_CONTEXT_REBUILD_EVERY_INVALID", codeOf(rebuild.bodyAsText()))

        coVerify(exactly = 0) { profiles.savePreferences(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a snapshot model from a vendor without a key is refused`() = testApplication {
        app()
        coEvery { credentials.getCustomerApiKeyForVendor(AIVendor.CLAUDE, "CU-1") } returns null

        val response = save("""{"aiConfigPreferences":{"contextSnapshotModel":{"aiVendor":"CLAUDE","model":"claude-haiku-4-5"}}}""")

        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals("GENERATION_CONTEXT_SNAPSHOT_MODEL_NO_KEY", codeOf(response.bodyAsText()))
        coVerify(exactly = 0) { profiles.savePreferences(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a blank snapshot model clears it without a key check`() = testApplication {
        app()

        val response = save("""{"aiConfigPreferences":{"contextSnapshotModel":{"aiVendor":"OPENAI","model":""}}}""")

        assertEquals(HttpStatusCode.OK, response.status)
        coVerify(exactly = 0) { credentials.getCustomerApiKeyForVendor(any(), any()) }
        coVerify {
            profiles.savePreferences(
                "CU-1", null, null, null, null, null, null, null, null, null, null,
                ContextPreferences(snapshotModel = AIConfig(AIVendor.OPENAI, ""))
            )
        }
    }
}
