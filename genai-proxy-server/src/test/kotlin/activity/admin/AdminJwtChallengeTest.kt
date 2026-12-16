package com.genflowly.activity.admin

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.auth.jwt.jwt
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** A missing or forged token on an admin route is a 401 that carries a message code; elsewhere Ktor's own 401. */
class AdminJwtChallengeTest {

    private fun io.ktor.server.testing.ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            jwt("auth0") {
                verifier(JWT.require(Algorithm.HMAC256("test-secret")).build())
                validate { JWTPrincipal(it.payload) }
                challenge { scheme, realm -> call.respondJwtChallenge(scheme, realm) }
            }
        }
        routing {
            authenticate("auth0") {
                get("/api/v1/admin/system-api-keys") { call.respondText("ok") }
                get("/api/v1/conversations") { call.respondText("ok") }
            }
        }
    }

    @Test
    fun `an admin route answers a missing or forged token with NOT_SIGNED_IN`() = testApplication {
        setUp()
        val missing = client.get("/api/v1/admin/system-api-keys")
        val forged = client.get("/api/v1/admin/system-api-keys") {
            bearerAuth(JWT.create().withSubject("x").sign(Algorithm.HMAC256("not-the-secret")))
        }

        listOf(missing, forged).forEach { response ->
            assertEquals(HttpStatusCode.Unauthorized, response.status)
            assertTrue(response.bodyAsText().contains("\"code\":\"NOT_SIGNED_IN\""), response.bodyAsText())
            assertNotNull(response.headers[HttpHeaders.WWWAuthenticate])
        }
    }

    @Test
    fun `other routes keep the plain 401 challenge`() = testApplication {
        setUp()
        val response = client.get("/api/v1/conversations")
        assertEquals(HttpStatusCode.Unauthorized, response.status)
        assertEquals("", response.bodyAsText())
        assertNotNull(response.headers[HttpHeaders.WWWAuthenticate])
    }
}
