package com.genflowly.activity

import com.genflowly.registerHealthRoute
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * UA-679: the deploy workflows read whether the live proxy signs its engine
 * calls from GET /health, and keep the engine in report mode until it does.
 * They read there too whether the index embeds what is saved.
 */
class HealthRouteTest {

    private fun health(signs: Boolean = false, indexSaves: Boolean? = null, check: suspend (io.ktor.client.statement.HttpResponse) -> Unit) = testApplication {
        application { routing { registerHealthRoute(signs, indexSaves) } }
        check(client.get("/health"))
    }

    @Test
    fun `a proxy that signs its engine calls says so on health`() = health(signs = true) { response ->
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("v1", response.headers["X-Engine-Calls-Signed"])
        assertEquals("""{"status":"healthy"}""", response.bodyAsText())
    }

    @Test
    fun `a proxy without the key says nothing`() = health(signs = false) { response ->
        assertEquals(HttpStatusCode.OK, response.status)
        assertNull(response.headers["X-Engine-Calls-Signed"])
        assertNull(response.headers["X-Index-Saves"])
        assertEquals("""{"status":"healthy"}""", response.bodyAsText())
    }

    @Test
    fun `a stage with its index says who embeds what is saved`() {
        for ((byTheIndex, said) in mapOf(true to "on", false to "off")) health(indexSaves = byTheIndex) { response ->
            assertEquals(said, response.headers["X-Index-Saves"])
            assertEquals("""{"status":"healthy"}""", response.bodyAsText())
        }
    }
}
