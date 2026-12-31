package com.genflowly.activity

import com.genflowly.activity.customer.registerConnectorsRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.ConnectorCatalog
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** `GET /api/v1/connectors/catalog`: a signed-in session only, and the reviewed file as it is. */
class ConnectorCatalogRoutesTest {

    private val path = "/api/v1/connectors/catalog"

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { it.token.removePrefix("jwt-").takeIf { _ -> it.token.startsWith("jwt-") }?.let(::ApiKeyPrincipal) } }
            bearer("apiKey") { authenticate { it.token.removePrefix("key-").takeIf { _ -> it.token.startsWith("key-") }?.let(::ApiKeyPrincipal) } }
        }
        routing { registerConnectorsRoutes(mockk(relaxed = true), mockk(relaxed = true)) }
    }

    @Test
    fun `a caller without a credential is refused`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Unauthorized, client.get(path).status)
    }

    @Test
    fun `a developer API key is refused`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Unauthorized, client.get(path) { bearerAuth("key-CU-A") }.status)
    }

    @Test
    fun `a signed-in session gets every entry with its fields`() = testApplication {
        setUp()
        val response = client.get(path) { bearerAuth("jwt-CU-A") }
        assertEquals(HttpStatusCode.OK, response.status)

        val entries = Json.parseToJsonElement(response.bodyAsText()).jsonObject.getValue("entries").jsonArray
        assertEquals(ConnectorCatalog.response.entries.size, entries.size)
        entries.forEach { entry ->
            val fields = entry.jsonObject
            assertEquals(setOf("id", "name", "descriptionKey", "logo", "address", "connects"), fields.keys)
            assertTrue(fields.getValue("address").jsonPrimitive.content.startsWith("https://"))
            assertTrue(fields.getValue("connects").jsonPrimitive.content in setOf("key", "none"))
        }
        val deepWiki = entries.map { it.jsonObject }.single { it.getValue("id").jsonPrimitive.content == "deepwiki" }
        assertEquals("https://mcp.deepwiki.com/mcp", deepWiki.getValue("address").jsonPrimitive.content)
        assertEquals("none", deepWiki.getValue("connects").jsonPrimitive.content)
    }

    @Test
    fun `two customers get the same list`() = testApplication {
        setUp()
        val a = client.get(path) { bearerAuth("jwt-CU-A") }.bodyAsText()
        val b = client.get(path) { bearerAuth("jwt-CU-B") }.bodyAsText()
        assertEquals(a, b)
    }
}
