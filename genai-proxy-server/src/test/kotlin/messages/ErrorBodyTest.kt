package com.genflowly.messages

import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** F-36 (UA-715): a 4xx body carries a server message code and the catalog's text, never an exception's. */
class ErrorBodyTest {
    private val leak = "Table CustomerCredentials, row of jane@example.com: the vendor said the key ending 4f2a is over quota"

    @Test
    fun `a route that answers an uncoded exception with 4xx sends only the fallback code`() = testApplication {
        install(ContentNegotiation) { json() }
        routing {
            get("/bad") {
                try {
                    require(false) { leak }
                } catch (e: IllegalArgumentException) {
                    call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
                }
            }
            get("/missing") {
                try {
                    error(leak)
                } catch (e: IllegalStateException) {
                    call.respondError(HttpStatusCode.NotFound, e, GeneralMessage.INVALID_REQUEST)
                }
            }
        }
        for ((path, status) in listOf("/bad" to HttpStatusCode.BadRequest, "/missing" to HttpStatusCode.NotFound)) {
            val response = client.get(path)
            val body = response.bodyAsText()
            assertEquals(status, response.status)
            assertTrue("\"code\":\"INVALID_REQUEST\"" in body, body)
            listOf("CustomerCredentials", "4f2a", "jane@").forEach { assertTrue(it !in body, "$it in $body") }
            assertTrue("\"detail\":null" in body, body)
        }
    }
}
