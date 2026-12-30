package com.genflowly.activity

import com.genflowly.Routes
import com.genflowly.activity.indexing.registerIndexingRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.EmbeddingVendor
import com.genflowly.service.AccountEmbeddingModel
import com.genflowly.service.ConversationIndexingService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.OlderItems
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.get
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
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject

/** DELETE /indexing/chats over HTTP: it deletes the customer's indexed chats and says how many went. */
class IndexingRoutesTest {

    private val indexing = mockk<ConversationIndexingService>()
    private val olderItems = mockk<OlderItems>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true)

    private fun ApplicationTestBuilder.setUpRoutes() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerIndexingRoutes(indexing, profiles, olderItems) }
    }

    @Test
    fun `deleting indexed chats reports how many vectors went`() = testApplication {
        setUpRoutes()
        coEvery { indexing.deleteIndexedChats("CU-1") } returns 12

        val response = client.delete(Routes.INDEXED_CHATS) { bearerAuth("CU-1") }

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("""{"status":"success","deleted":12}""", response.bodyAsText())
    }

    @Test
    fun `a vector DB that can't be cleared is a 500`() = testApplication {
        setUpRoutes()
        coEvery { indexing.deleteIndexedChats("CU-1") } throws IllegalStateException("Vector purge failed: 500")

        assertEquals(HttpStatusCode.InternalServerError, client.delete(Routes.INDEXED_CHATS) { bearerAuth("CU-1") }.status)
    }

    @Test
    fun `older items are embedded again for whom the token names, and a second time for nobody`() = testApplication {
        setUpRoutes()
        coEvery { olderItems.offer("CU-1") } returns AccountEmbeddingModel(EmbeddingVendor.VOYAGE, "voyage-4-large")
        coEvery { olderItems.offer("CU-2") } returns null
        coEvery { olderItems.embedAgain("CU-1") } returns true andThen false andThenThrows IllegalStateException("secret-table")

        assertEquals("""{"canEmbedAgain":true,"model":"voyage-4-large","vendor":"VOYAGE"}""", client.get(Routes.OLDER_ITEMS) { bearerAuth("CU-1") }.bodyAsText())
        assertEquals("false", Json.parseToJsonElement(client.get(Routes.OLDER_ITEMS) { bearerAuth("CU-2") }.bodyAsText()).jsonObject["canEmbedAgain"].toString())

        suspend fun ask() = client.post(Routes.OLDER_ITEMS_EMBED_AGAIN) {
            bearerAuth("CU-1")
            contentType(ContentType.Application.Json)
            setBody("""{"customerId":"CU-2","targetCustomerId":"CU-2"}""")
        }
        assertEquals(HttpStatusCode.Accepted, ask().status)
        val second = ask()
        assertEquals(HttpStatusCode.Conflict, second.status)
        assertTrue("SEARCH_OLDER_ITEMS_UP_TO_DATE" in second.bodyAsText())
        val failed = ask()
        assertEquals(HttpStatusCode.InternalServerError, failed.status)
        assertFalse("secret-table" in failed.bodyAsText())
        coVerify(exactly = 0) { olderItems.embedAgain("CU-2") }

        assertEquals(listOf(HttpStatusCode.Unauthorized, HttpStatusCode.Unauthorized),
            listOf(client.get(Routes.OLDER_ITEMS).status, client.post(Routes.OLDER_ITEMS_EMBED_AGAIN).status))
    }
}
