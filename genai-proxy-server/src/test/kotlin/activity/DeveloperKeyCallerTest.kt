package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.service.DeveloperKeyCaller
import com.genflowly.service.markDeveloperKeyCalls
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.bearer
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import kotlinx.coroutines.currentCoroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals

/** markDeveloperKeyCalls marks a developer key's calls, after authentication, on every route below it, and no session's (UA-705). */
class DeveloperKeyCallerTest {

    @Test
    fun `a key's call is marked in the route handler, a session's and an anonymous one aren't`() = testApplication {
        install(Authentication) {
            bearer("auth0") {
                authenticate { if (it.token == "jwt") JWTPrincipal(JWT.decode(JWT.create().withClaim("sub", "u").sign(Algorithm.none()))) else null }
            }
            bearer("apiKey") { authenticate { if (it.token == "key") ApiKeyPrincipal("CU1") else null } }
        }
        routing {
            markDeveloperKeyCalls()
            authenticate("auth0", "apiKey") {
                get("/probe") { call.respondText((currentCoroutineContext()[DeveloperKeyCaller] != null).toString()) }
            }
            get("/open") { call.respondText((currentCoroutineContext()[DeveloperKeyCaller] != null).toString()) }
        }

        assertEquals("true", client.get("/probe") { bearerAuth("key") }.bodyAsText())
        assertEquals("false", client.get("/probe") { bearerAuth("jwt") }.bodyAsText())
        assertEquals("false", client.get("/open").bodyAsText())
    }
}
