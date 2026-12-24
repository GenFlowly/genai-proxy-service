package com.genflowly.activity

import com.genflowly.activity.desktop.registerDeviceRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.CustomerDevice
import com.genflowly.models.api.KeyDelivery
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.DeviceRecord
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
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The device routes over a mocked registry: the sign-in, the shapes, the current Mac, revoke and the audit. */
class DeviceRoutesTest {

    private val macA = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val macB = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
    private val publicKey = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEabc123"
    private val devices = mockk<CustomerDeviceRepository>()

    private fun record(id: String, name: String = "Studio", revokedAt: String? = null) = DeviceRecord(
        CustomerDevice(id, name, "0.4.0", "2026-12-24T10:00:00Z", "2026-12-24T11:00:00Z", revokedAt), publicKey, "P-256",
    )

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerDeviceRoutes(devices, mockk<CustomerProfileService>(relaxed = true)) }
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
}
