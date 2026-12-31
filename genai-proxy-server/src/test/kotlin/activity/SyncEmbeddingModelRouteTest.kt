package com.genflowly.activity

import com.genflowly.activity.sync.registerSyncEmbeddingModelRoute
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.EmbeddingVendor
import com.genflowly.service.AccountEmbeddingModel
import com.genflowly.service.AccountEmbeddingModelService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** UA-637: a Mac asks which model the account embeds with. */
class SyncEmbeddingModelRouteTest {

    private val accountModel = mockk<AccountEmbeddingModelService>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true)
    private val voyage = AccountEmbeddingModel(EmbeddingVendor.VOYAGE, "voyage-4-large")

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerSyncEmbeddingModelRoute(accountModel, profiles) }
    }

    private suspend fun HttpResponse.json() = Json.parseToJsonElement(bodyAsText()).jsonObject

    @Test
    fun `the account's model is answered, null fields without an embedding key`() = testApplication {
        setUp()
        coEvery { accountModel.resolve("CU-A") } returns voyage andThen null

        val with = client.get("/api/v1/sync/embedding-model") { bearerAuth("CU-A") }.json()
        assertEquals(listOf("voyage/voyage-4-large", "VOYAGE", "voyage-4-large"),
            listOf("model", "vendor", "modelName").map { with[it]?.jsonPrimitive?.content })

        val without = client.get("/api/v1/sync/embedding-model") { bearerAuth("CU-A") }.json()
        assertEquals(listOf(null, null, null), listOf("model", "vendor", "modelName").map { without[it]?.jsonPrimitive?.contentOrNullable() })
        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/sync/embedding-model").status)
    }

    private fun kotlinx.serialization.json.JsonPrimitive.contentOrNullable(): String? = if (this is kotlinx.serialization.json.JsonNull) null else content
}
