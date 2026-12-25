package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.activity.desktop.DeviceLimits
import com.genflowly.activity.desktop.registerDeviceRoutes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.DeviceMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.CustomerDevice
import com.genflowly.models.api.KeyDelivery
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.DeviceRecord
import com.genflowly.repository.DeviceRegistrationCounts
import com.genflowly.repository.DeviceRegistration
import com.genflowly.service.CustomerProfileService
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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.security.KeyPairGenerator
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The device routes over a mocked registry: the sign-in (an Auth0 JWT, never a developer API
 * key), the shapes, the device key's curve, the key a live Mac keeps, the account's limits, the
 * current Mac, revoke and the audit.
 */
class DeviceRoutesTest {

    private val macA = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val macB = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
    private val publicKey = ecPublicKey("secp256r1")
    private val devices = mockk<CustomerDeviceRepository>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true).also {
        coEvery { it.getCustomerIdForToken(any(), any()) } answers { firstArg() }
    }

    private fun record(id: String, name: String = "Studio", revokedAt: String? = null, key: String = publicKey) = DeviceRecord(
        CustomerDevice(id, name, "0.4.0", "2026-12-24T10:00:00Z", "2026-12-24T11:00:00Z", revokedAt), key, "P-256",
    )

    /** As in production: "auth0" takes only JWTs, here any bearer that isn't a developer key; "apiKey" takes gfy_ keys. */
    private fun ApplicationTestBuilder.setUp(limits: DeviceLimits = DeviceLimits()) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") {
                authenticate { credential ->
                    credential.token.takeUnless { it.startsWith("gfy_") }?.let { sub ->
                        JWTPrincipal(JWT.decode(JWT.create().withSubject(sub).withClaim("sub", sub).sign(Algorithm.none())))
                    }
                }
            }
            bearer("apiKey") { authenticate { credential -> credential.token.takeIf { it.startsWith("gfy_") }?.let { ApiKeyPrincipal("CU-A") } } }
        }
        routing { registerDeviceRoutes(devices, profiles, limits = limits) }
    }

    private fun newMac(active: Int = 0, recent: Int = 0) {
        coEvery { devices.get("CU-A", any()) } returns null
        coEvery { devices.registrationCounts("CU-A", any()) } returns DeviceRegistrationCounts(active, recent)
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private suspend fun HttpResponse.code(): String? = json()["code"]?.jsonPrimitive?.content

    private fun registerBody(id: String = macA, name: String = "Studio", alg: String = "P-256", key: String = publicKey) =
        """{"deviceId":"$id","name":"$name","publicKey":"$key","alg":"$alg","appVersion":"0.4.0"}"""

    private suspend fun ApplicationTestBuilder.register(body: String, userAgent: String? = null): HttpResponse =
        client.post("/api/v1/devices") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            userAgent?.let { header(HttpHeaders.UserAgent, it) }
            setBody(body)
        }

    @Test
    fun `a developer API key is refused on every device route, and nothing is read`() = testApplication {
        setUp()
        val key = "gfy_" + "k".repeat(40)
        val agent = "GenflowlyDesktop/9.9.9 runner/$macA"
        listOf(
            client.post("/api/v1/devices") { bearerAuth(key); header(HttpHeaders.UserAgent, agent); contentType(ContentType.Application.Json); setBody(registerBody()) },
            client.get("/api/v1/devices") { bearerAuth(key) },
            client.post("/api/v1/devices/$macA/revoke") { bearerAuth(key) },
            client.get("/api/v1/devices/$macA/audit") { bearerAuth(key) },
        ).forEach { assertEquals(HttpStatusCode.Unauthorized, it.status) }
        coVerify(exactly = 0) { devices.register(any(), any()) }
        coVerify(exactly = 0) { devices.list(any()) }
    }

    @Test
    fun `a key on another curve, or not a key at all, is refused`() = testApplication {
        setUp()
        newMac()
        val p256 = Base64.getDecoder().decode(publicKey)
        val offCurve = p256.copyOf().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 0x01).toByte() }
        val withTrailingByte = p256 + byteArrayOf(0)
        listOf(
            ecPublicKey("secp384r1"),
            SECP256K1_FROM_NODE,
            Base64.getEncoder().encodeToString(KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair().public.encoded),
            Base64.getEncoder().encodeToString(offCurve),
            Base64.getEncoder().encodeToString(withTrailingByte),
            Base64.getEncoder().encodeToString("not a key at all".toByteArray()),
        ).forEach { key ->
            val response = register(registerBody(key = key))
            assertEquals(HttpStatusCode.BadRequest to "DEVICE_INVALID", response.status to response.code(), key)
        }
        coVerify(exactly = 0) { devices.register(any(), any()) }
    }

    @Test
    fun `the key the Mac app makes is accepted`() = testApplication {
        setUp()
        newMac()
        coEvery { devices.register("CU-A", any()) } returns record(macA, key = P256_FROM_NODE)

        assertEquals(HttpStatusCode.OK, register(registerBody(key = P256_FROM_NODE)).status)
    }

    @Test
    fun `a revoked Mac's key in another base64 spelling is still that key, and every key is stored in one spelling`() = testApplication {
        setUp()
        val variant = otherSpelling(publicKey)
        val unpadded = publicKey.trimEnd('=')
        assertTrue(variant != publicKey && Base64.getDecoder().decode(variant).contentEquals(Base64.getDecoder().decode(publicKey)))
        coEvery { devices.get("CU-A", macA) } returns record(macA, revokedAt = "2026-12-24T12:00:00Z")
        val saved = mutableListOf<DeviceRegistration>()
        coEvery { devices.register("CU-A", capture(saved)) } returns null

        listOf(variant, unpadded).forEach { spelling ->
            val response = register(registerBody(key = spelling))
            assertEquals(HttpStatusCode.Forbidden to "DEVICE_REVOKED", response.status to response.code(), spelling)
        }
        assertEquals(listOf(publicKey, publicKey), saved.map { it.publicKey })
        coVerify(exactly = 0) { devices.registrationCounts(any(), any()) }
    }

    @Test
    fun `a live Mac's registered key can't be replaced`() = testApplication {
        setUp()
        coEvery { devices.get("CU-A", macA) } returns record(macA)
        coEvery { devices.register("CU-A", any()) } throws ConflictException(DeviceMessage.DEVICE_KEY_CHANGED)

        val response = register(registerBody(key = ecPublicKey("secp256r1")))

        assertEquals(HttpStatusCode.Conflict to "DEVICE_KEY_CHANGED", response.status to response.code())
    }

    @Test
    fun `a new Mac past the account's limits is refused, and a Mac refreshing its own row is not counted`() = testApplication {
        setUp(DeviceLimits(maxActive = 2, registrationsPerHour = 3))

        newMac(active = 2, recent = 0)
        val tooMany = register(registerBody())
        assertEquals(HttpStatusCode.Conflict to "DEVICE_LIMIT_REACHED", tooMany.status to tooMany.code())

        newMac(active = 1, recent = 3)
        val tooFast = register(registerBody())
        assertEquals(HttpStatusCode.TooManyRequests to "DEVICE_REGISTRATIONS_RATE_LIMITED", tooFast.status to tooFast.code())
        assertEquals("3600", tooFast.headers[HttpHeaders.RetryAfter])
        coVerify(exactly = 0) { devices.register(any(), any()) }

        coEvery { devices.get("CU-A", macA) } returns record(macA)
        coEvery { devices.register("CU-A", any()) } returns record(macA)
        assertEquals(HttpStatusCode.OK, register(registerBody()).status)

        coEvery { devices.get("CU-A", macA) } returns record(macA, revokedAt = "2026-12-24T12:00:00Z", key = ecPublicKey("secp256r1"))
        assertEquals(HttpStatusCode.TooManyRequests, register(registerBody()).status, "a revoked Mac with a new key is a new registration")
    }

    @Test
    fun `every route needs a sign-in`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Unauthorized, client.post("/api/v1/devices").status)
        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/devices").status)
        assertEquals(HttpStatusCode.Unauthorized, client.post("/api/v1/devices/$macA/revoke").status)
        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/devices/$macA/audit").status)
    }

    @Test
    fun `a Mac registers under its account and hears itself as current`() = testApplication {
        setUp()
        val saved = slot<DeviceRegistration>()
        newMac()
        coEvery { devices.register("CU-A", capture(saved)) } returns record(macA)

        val response = register(registerBody(name = "  Studio  "), userAgent = "Mozilla/5.0 GenflowlyDesktop/0.4.0 runner/$macA")

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(DeviceRegistration(macA, "Studio", publicKey, "P-256", "0.4.0"), saved.captured)
        val body = response.json()
        assertEquals(macA, body["id"]?.jsonPrimitive?.content)
        assertEquals("Studio", body["name"]?.jsonPrimitive?.content)
        assertEquals("0.4.0", body["appVersion"]?.jsonPrimitive?.content)
        assertEquals("2026-12-24T10:00:00Z", body["registeredAt"]?.jsonPrimitive?.content)
        assertEquals("2026-12-24T11:00:00Z", body["lastSeenAt"]?.jsonPrimitive?.content)
        assertTrue(body["current"]!!.jsonPrimitive.boolean)
        assertNull(body["publicKey"])
    }

    @Test
    fun `a bad registration is refused before anything is written`() = testApplication {
        setUp()
        assertEquals("INVALID_REQUEST_BODY", register("not json").code())
        assertEquals("DESKTOP_RUNNER_ID_INVALID", register(registerBody(id = "../etc")).code())
        assertEquals("DEVICE_INVALID", register(registerBody(name = "")).code())
        assertEquals("DEVICE_INVALID", register(registerBody(name = "x".repeat(129))).code())
        assertEquals("DEVICE_INVALID", register(registerBody(alg = "RSA")).code())
        assertEquals("DEVICE_INVALID", register(registerBody(key = "not base64!")).code())
        assertEquals(HttpStatusCode.BadRequest, register(registerBody(name = "")).status)
        coVerify(exactly = 0) { devices.register(any(), any()) }
    }

    @Test
    fun `a revoked Mac is told so`() = testApplication {
        setUp()
        coEvery { devices.get("CU-A", macA) } returns record(macA, revokedAt = "2026-12-24T12:00:00Z")
        coEvery { devices.register("CU-A", any()) } returns null
        val response = register(registerBody())
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("DEVICE_REVOKED", response.code())
    }

    @Test
    fun `the list marks the Mac that asks, and a web browser marks none`() = testApplication {
        setUp()
        coEvery { devices.list("CU-A") } returns listOf(record(macA), record(macB, "Air", revokedAt = "2026-12-24T12:00:00Z"))

        val fromMac = client.get("/api/v1/devices") {
            bearerAuth("CU-A")
            header(HttpHeaders.UserAgent, "Mozilla/5.0 GenflowlyDesktop/0.4.0 runner/${macB.uppercase()}")
        }
        assertEquals(HttpStatusCode.OK, fromMac.status)
        val listed = fromMac.json()["devices"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf(macA, macB), listed.map { it["id"]?.jsonPrimitive?.content })
        assertEquals(listOf(false, true), listed.map { it["current"]!!.jsonPrimitive.boolean })
        assertEquals("2026-12-24T12:00:00Z", listed[1]["revokedAt"]?.jsonPrimitive?.content)
        assertNull(listed[0]["revokedAt"]?.jsonPrimitive?.takeIf { it.content != "null" })

        val fromWeb = client.get("/api/v1/devices") { bearerAuth("CU-A"); header(HttpHeaders.UserAgent, "Mozilla/5.0 Chrome/140") }
        assertTrue(fromWeb.json()["devices"]!!.jsonArray.none { it.jsonObject["current"]!!.jsonPrimitive.boolean })
    }

    @Test
    fun `revoking answers the Mac as it stands, and an unknown Mac is not found`() = testApplication {
        setUp()
        coEvery { devices.revoke("CU-A", macA) } returns true
        coEvery { devices.get("CU-A", macA) } returns record(macA, revokedAt = "2026-12-24T12:00:00Z")
        coEvery { devices.revoke("CU-A", macB) } returns false

        val revoked = client.post("/api/v1/devices/$macA/revoke") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.OK, revoked.status)
        assertEquals("2026-12-24T12:00:00Z", revoked.json()["revokedAt"]?.jsonPrimitive?.content)
        assertFalse(revoked.json()["current"]!!.jsonPrimitive.boolean)

        val missing = client.post("/api/v1/devices/$macB/revoke") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.NotFound, missing.status)
        assertEquals("DEVICE_NOT_FOUND", missing.code())

        val bad = client.post("/api/v1/devices/not-a-mac/revoke") { bearerAuth("CU-A") }
        assertEquals("DESKTOP_RUNNER_ID_INVALID", bad.code())
    }

    @Test
    fun `the audit lists the keys handed to a Mac`() = testApplication {
        setUp()
        coEvery { devices.get("CU-A", macA) } returns record(macA)
        coEvery { devices.get("CU-A", macB) } returns null
        coEvery { devices.deliveries("CU-A", macA) } returns listOf(KeyDelivery("llm", "openai", "2026-12-24T12:00:00Z"))

        val response = client.get("/api/v1/devices/$macA/audit") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.OK, response.status)
        val deliveries = response.json()["deliveries"]!!.jsonArray.map { it.jsonObject }
        assertEquals(1, deliveries.size)
        assertEquals("llm", deliveries[0]["keyKind"]?.jsonPrimitive?.content)
        assertEquals("openai", deliveries[0]["vendor"]?.jsonPrimitive?.content)
        assertEquals("2026-12-24T12:00:00Z", deliveries[0]["at"]?.jsonPrimitive?.content)

        assertEquals("DEVICE_NOT_FOUND", client.get("/api/v1/devices/$macB/audit") { bearerAuth("CU-A") }.code())
    }

    private companion object {
        /** The public half of a pair made with the Mac app's generateDeviceKeyPair (Node crypto, P-256, spki/der). */
        const val P256_FROM_NODE = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEh4D5qFMWDksLKiJrwkFk+Q0+AvXV9lOPLuWfZmZzEcoPaSy/SBH0FX95oPSSymHhzUfaq4IiGz215JVTh3Rj1Q=="
        /** The public half of a Node crypto pair on secp256k1, which the JDK can't read. */
        const val SECP256K1_FROM_NODE = "MFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAEqhTgRJi28Q83dAu3Ufp3aD5z9Pwx8fw0ZFulRBszBTMgAmECL9iHv0jLnpwZm+KWTS7nRjk7fmYTz18V70AzVA=="

        /** The same bytes as [canonical], spelled with the unused bits of its last base64 digit set. */
        fun otherSpelling(canonical: String): String {
            val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
            val body = canonical.trimEnd('=')
            val padding = canonical.length - body.length
            val last = alphabet.indexOf(body.last())
            val unused = if (padding == 2) 0x0F else 0x03
            return body.dropLast(1) + alphabet[last or unused] + "=".repeat(padding)
        }

        fun ecPublicKey(curve: String): String = Base64.getEncoder().encodeToString(
            KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec(curve)) }.generateKeyPair().public.encoded
        )
    }
}
