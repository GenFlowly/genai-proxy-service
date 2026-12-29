package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.activity.desktop.DeviceAccess
import com.genflowly.activity.desktop.registerDeviceRoutes
import com.genflowly.models.api.CustomerDevice
import com.genflowly.models.api.GetDeviceKeysResponse
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.DeviceRecord
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DeviceKeyDeliveryService
import com.genflowly.utils.deviceProofMessage
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.slot
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.time.Instant
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Key delivery is bound to the device, not to a header the caller writes (UA-683): with the
 * proof required, a Mac signs a one-use server challenge with its registered device key, and a
 * caller that only knows a runner id gets nothing. With AUTH0_DESKTOP_CLIENT_IDS set, a web-app
 * token can neither register a Mac nor receive its keys, while it can still list and revoke them.
 */
class DeviceProofRoutesTest {

    private val mac = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val customerId = "CU-A"
    private val now = Instant.parse("2026-12-25T10:00:00Z")
    private val deviceKey = p256()
    private val attackerKey = p256()
    private val devices = mockk<CustomerDeviceRepository>()
    private val delivery = mockk<DeviceKeyDeliveryService>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true).also {
        coEvery { it.getCustomerIdForToken(any(), any()) } returns customerId
    }

    private fun p256(): KeyPair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
    private fun spki(pair: KeyPair) = Base64.getEncoder().encodeToString(pair.public.encoded)
    private fun sign(pair: KeyPair, text: String): String = Base64.getEncoder().encodeToString(
        Signature.getInstance("SHA256withECDSA").run { initSign(pair.private); update(text.toByteArray()); sign() }
    )

    private fun record(revokedAt: String? = null) = DeviceRecord(
        CustomerDevice(mac, "Studio", "0.4.0", "2026-12-24T10:00:00Z", "2026-12-24T11:00:00Z", revokedAt), spki(deviceKey), "P-256",
    )

    /** "auth0" takes any bearer as a JWT of its sub, with the azp the token names after a dot. */
    private fun ApplicationTestBuilder.setUp(access: DeviceAccess) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") {
                authenticate { credential ->
                    val (sub, azp) = credential.token.split(".").let { it[0] to it.getOrElse(1) { "web-azp" } }
                    JWTPrincipal(JWT.decode(JWT.create().withSubject(sub).withClaim("sub", sub).withClaim("azp", azp).sign(Algorithm.none())))
                }
            }
        }
        routing { registerDeviceRoutes(devices, profiles, keyDelivery = delivery, access = access, clock = { now }) }
        coEvery { devices.get(customerId, mac) } returns record()
        coEvery { delivery.deliver(customerId, any(), any()) } returns GetDeviceKeysResponse(emptyList(), emptyList(), now.toString())
    }

    private suspend fun ApplicationTestBuilder.pull(token: String = "u.desktop-azp", challenge: String? = null, signature: String? = null, runner: String? = mac): HttpResponse =
        client.get("/api/v1/devices/$mac/keys") {
            bearerAuth(token)
            runner?.let { header(HttpHeaders.UserAgent, "GenflowlyDesktop/9.9.9 runner/$it") }
            challenge?.let { header("X-Device-Challenge", it) }
            signature?.let { header("X-Device-Signature", it) }
        }

    private suspend fun HttpResponse.code(): String? = Json.parseToJsonElement(bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content

    @Test
    fun `with the proof required, a runner id in the user agent gets no keys`() = testApplication {
        setUp(DeviceAccess(proofRequired = true))

        val response = pull()

        assertEquals(HttpStatusCode.Forbidden to "DEVICE_PROOF_REQUIRED", response.status to response.code())
        coVerify(exactly = 0) { delivery.deliver(any(), any(), any()) }
    }

    @Test
    fun `a challenge signed with the registered device key gets the keys once, with no user agent needed`() = testApplication {
        setUp(DeviceAccess(proofRequired = true))
        val stored = slot<String>()
        coEvery { devices.issueChallenge(customerId, mac, capture(stored), now.plusSeconds(120)) } returns true

        val issued = client.post("/api/v1/devices/$mac/challenge") { bearerAuth("u.desktop-azp") }
        assertEquals(HttpStatusCode.OK, issued.status)
        val challenge = Json.parseToJsonElement(issued.bodyAsText()).jsonObject["challenge"]!!.jsonPrimitive.content
        assertEquals(stored.captured, challenge)
        coEvery { devices.consumeChallenge(customerId, mac, challenge, now) } returnsMany listOf(true, false)
        val signature = sign(deviceKey, deviceProofMessage(customerId, mac, challenge))

        assertEquals(HttpStatusCode.OK, pull(challenge = challenge, signature = signature, runner = null).status)
        val replay = pull(challenge = challenge, signature = signature, runner = null)
        assertEquals(HttpStatusCode.Forbidden to "DEVICE_PROOF_INVALID", replay.status to replay.code())
        coVerify(exactly = 1) { delivery.deliver(customerId, any(), any()) }
    }

    @Test
    fun `a proof by another key, for another device or account, or of another text is refused even when not required`() = testApplication {
        setUp(DeviceAccess())
        coEvery { devices.consumeChallenge(any(), any(), any(), any()) } returns true
        val challenge = "c-1"
        listOf(
            sign(attackerKey, deviceProofMessage(customerId, mac, challenge)),
            sign(deviceKey, deviceProofMessage("CU-B", mac, challenge)),
            sign(deviceKey, deviceProofMessage(customerId, "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", challenge)),
            sign(deviceKey, deviceProofMessage(customerId, mac, "c-2")),
            "not a signature",
        ).forEach { signature ->
            val response = pull(challenge = challenge, signature = signature)
            assertEquals(HttpStatusCode.Forbidden to "DEVICE_PROOF_INVALID", response.status to response.code())
        }
        coVerify(exactly = 0) { delivery.deliver(any(), any(), any()) }
        coVerify(exactly = 0) { devices.consumeChallenge(any(), any(), any(), any()) }
    }

    @Test
    fun `another account's Mac gets no challenge and gives no keys, even with a proof its owner signed`() = testApplication {
        setUp(DeviceAccess(proofRequired = true))
        coEvery { profiles.getCustomerIdForToken("v", any()) } returns "CU-B"
        coEvery { devices.get("CU-B", mac) } returns null
        val challenge = "c-of-CU-A"
        val signature = sign(deviceKey, deviceProofMessage(customerId, mac, challenge))

        val issued = client.post("/api/v1/devices/$mac/challenge") { bearerAuth("v.desktop-azp") }
        val pulled = pull(token = "v.desktop-azp", challenge = challenge, signature = signature, runner = null)

        assertEquals(HttpStatusCode.NotFound to "DEVICE_NOT_FOUND", issued.status to issued.code())
        assertEquals(HttpStatusCode.NotFound to "DEVICE_NOT_FOUND", pulled.status to pulled.code())
        coVerify(exactly = 0) { devices.issueChallenge(any(), any(), any(), any()) }
        coVerify(exactly = 0) { devices.consumeChallenge(any(), any(), any(), any()) }
        coVerify(exactly = 0) { delivery.deliver(any(), any(), any()) }
    }

    @Test
    fun `a revoked Mac gets no challenge`() = testApplication {
        setUp(DeviceAccess())
        coEvery { devices.get(customerId, mac) } returns record(revokedAt = "2026-12-24T12:00:00Z")

        val response = client.post("/api/v1/devices/$mac/challenge") { bearerAuth("u.desktop-azp") }

        assertEquals(HttpStatusCode.Forbidden to "DEVICE_REVOKED", response.status to response.code())
        coVerify(exactly = 0) { devices.issueChallenge(any(), any(), any(), any()) }
    }

    @Test
    fun `with the Mac app's client ids set, a web-app token can't register a Mac or take its keys, but can list and revoke`() = testApplication {
        setUp(DeviceAccess(desktopClientIds = setOf("desktop-azp")))
        coEvery { devices.list(customerId) } returns listOf(record())
        coEvery { devices.revoke(customerId, mac) } returns true
        val web = "u.web-azp"

        val registered = client.post("/api/v1/devices") {
            bearerAuth(web)
            contentType(ContentType.Application.Json)
            setBody("""{"deviceId":"$mac","name":"Fake","publicKey":"${spki(attackerKey)}","alg":"P-256","appVersion":"9.9.9"}""")
        }
        assertEquals(HttpStatusCode.Forbidden to "DEVICE_CLIENT_NOT_ALLOWED", registered.status to registered.code())
        assertEquals("DEVICE_CLIENT_NOT_ALLOWED", client.post("/api/v1/devices/$mac/challenge") { bearerAuth(web) }.code())
        assertEquals("DEVICE_CLIENT_NOT_ALLOWED", pull(token = web).code())
        coVerify(exactly = 0) { devices.register(any(), any(), any()) }
        coVerify(exactly = 0) { delivery.deliver(any(), any(), any()) }

        assertEquals(HttpStatusCode.OK, client.get("/api/v1/devices") { bearerAuth(web) }.status)
        assertEquals(HttpStatusCode.OK, client.post("/api/v1/devices/$mac/revoke") { bearerAuth(web) }.status)
        assertEquals(HttpStatusCode.OK, pull().status, "the Mac app's own token still gets its keys")
    }
}
