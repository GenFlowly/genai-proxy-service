package com.genflowly.providers

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.HttpRequestRetry
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import mu.KLogger
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Making the collections of a customer's vector database. A 409 means that the database has no
 * room for one of them: asking again can't make room, so it is asked once.
 */
class EncodingServerClientEnsureCollectionsTest {

    private val userToken = JWT.create().withClaim("azp", "web-app-client").sign(Algorithm.HMAC256("test-secret"))

    private suspend fun timesAsked(status: HttpStatusCode): Int {
        var asked = 0
        val http = HttpClient(MockEngine { asked++; respond("""{"code":"VECTOR_DB_FULL"}""", status) }) {
            install(HttpRequestRetry) {
                retryServerErrorsButEngineRefusals(maxRetries = 3)
                constantDelay(millis = 1, randomizationMs = 0)
            }
            install(ContentNegotiation) { json() }
        }
        EncodingServerClient(http, mockk<KLogger>(relaxed = true), "http://encoding-server")
            .ensureCollections("CU1", "Bearer $userToken")
        return asked
    }

    @Test
    fun `a full database is not asked again`() = runTest {
        assertEquals(1, timesAsked(HttpStatusCode.Conflict))
    }

    @Test
    fun `a server error is`() = runTest {
        assertEquals(4, timesAsked(HttpStatusCode.InternalServerError))
    }
}
