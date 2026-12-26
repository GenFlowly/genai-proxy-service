package com.genflowly.config

import com.auth0.jwk.Jwk
import com.auth0.jwk.JwkProvider
import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.Routes
import com.genflowly.auth0Jwt
import io.ktor.client.plugins.websocket.WebSockets as ClientWebSockets
import io.ktor.client.plugins.websocket.webSocket
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.auth.principal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import io.ktor.websocket.send
import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.interfaces.RSAPrivateKey
import java.security.interfaces.RSAPublicKey
import java.util.Base64
import java.util.Date
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * F-28 (UA-707): a bearer token in the URL lands in edge logs, proxies and browser history, so
 * the "auth0" provider reads tokens from the Authorization header only, the voice session's
 * WebSocket included.
 */
class AccessTokenQueryTest {
    private val issuer = "https://tenant.example/"
    private val audience = "https://api.example"
    private val keys = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
    private val jwks = object : JwkProvider {
        override fun get(keyId: String): Jwk {
            val public = keys.public as RSAPublicKey
            fun b64(value: BigInteger) = Base64.getUrlEncoder().withoutPadding().encodeToString(value.toByteArray().dropWhile { it == 0.toByte() }.toByteArray())
            return Jwk.fromValues(mapOf("kid" to keyId, "kty" to "RSA", "alg" to "RS256", "use" to "sig", "n" to b64(public.modulus), "e" to b64(public.publicExponent)))
        }
    }
    private val token = JWT.create()
        .withIssuer(issuer).withAudience(audience).withSubject("auth0|user-1").withKeyId("k1")
        .withExpiresAt(Date(System.currentTimeMillis() + 600_000))
        .sign(Algorithm.RSA256(keys.public as RSAPublicKey, keys.private as RSAPrivateKey))

    private fun ApplicationTestBuilder.app() {
        install(ContentNegotiation) { json() }
        install(WebSockets)
        install(Authentication) { auth0Jwt(jwks, issuer, audience) }
        routing {
            authenticate("auth0") {
                get("/api/v1/conversations") { call.respondText(call.principal<JWTPrincipal>()!!.subject!!) }
                get(Routes.VOICE_SESSION) { call.respondText("not an upgrade") }
                webSocket(Routes.VOICE_SESSION) { send(call.principal<JWTPrincipal>()!!.subject!!) }
            }
        }
    }

    @Test
    fun `a token in the query string is refused on an ordinary route`() = testApplication {
        app()
        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/conversations?access_token=$token").status)
    }

    @Test
    fun `the same token in the Authorization header is accepted`() = testApplication {
        app()
        val response = client.get("/api/v1/conversations") { header(HttpHeaders.Authorization, "Bearer $token") }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("auth0|user-1", response.bodyAsText())
    }

    @Test
    fun `the voice WebSocket refuses a query token and takes the header`() = testApplication {
        app()
        val wsClient = createClient { install(ClientWebSockets) }
        val refused = runCatching {
            wsClient.webSocket("${Routes.VOICE_SESSION}?access_token=$token") { incoming.receive() }
        }
        assertTrue(refused.isFailure, "the upgrade with ?access_token= was accepted")
        assertEquals(HttpStatusCode.Unauthorized, client.get("${Routes.VOICE_SESSION}?access_token=$token").status)

        var greeted: String? = null
        wsClient.webSocket("${Routes.VOICE_SESSION}", request = { header(HttpHeaders.Authorization, "Bearer $token") }) {
            greeted = (incoming.receive() as Frame.Text).readText()
        }
        assertEquals("auth0|user-1", greeted)
    }
}
