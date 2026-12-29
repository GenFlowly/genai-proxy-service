package com.genflowly.activity

import com.genflowly.activity.desktop.registerDeviceRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.CustomerDevice
import com.genflowly.providers.EngineKeysClient
import com.genflowly.providers.RewrapKey
import com.genflowly.providers.RewrapResponse
import com.genflowly.providers.WrappedKey
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.DeviceRecord
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DeviceKeyDeliveryService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.parameter
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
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
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * UA-634: a Mac pulls the account's keys, each re-wrapped by the engine for its device key. Only
 * that Mac may ask, only while registered and not revoked; `since` narrows to what was set after
 * it; every key handed over is in the audit; the proxy relays the stored values and never opens them.
 */
class DeviceKeysRouteTest {

    private val mac = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val otherMac = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
    private val publicKey = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEabc123"
    private val now = Instant.parse("2026-12-24T12:00:00Z")
    private val devices = mockk<CustomerDeviceRepository>()
    private val credentials = mockk<CustomerCredentialsRepository>()
    private val engine = mockk<EngineKeysClient>()
    private val delivery = DeviceKeyDeliveryService(credentials, devices, engine, KotlinLogging.logger {}, clock = { now })

    private fun record(revokedAt: String? = null) = DeviceRecord(
        CustomerDevice(mac, "Studio", "0.4.0", "2026-12-24T10:00:00Z", "2026-12-24T11:00:00Z", revokedAt), publicKey, "P-256",
    )

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()

    private fun vendorRow(vendor: String, key: String, updatedAt: String? = null, setOn: String? = null, createdAt: String? = null) =
        mapOf("customerId" to s("CU-A"), "aiVendor" to s(vendor), "apiKey" to s(key)) +
            listOfNotNull(updatedAt?.let { "updatedAt" to s(it) }, setOn?.let { "setOn" to s(it) }, createdAt?.let { "createdAt" to s(it) })

    private fun blob(kind: String, vendor: String) = JsonObject(mapOf("v" to JsonPrimitive(1), "deviceKeyId" to JsonPrimitive("dk-1"),
        "aad" to JsonPrimitive("gfy-device-key:v1\nCU-A\n$mac\n$kind\n$vendor")))

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerDeviceRoutes(devices, mockk<CustomerProfileService>(relaxed = true), keyDelivery = delivery) }
        coEvery { devices.recordDelivery(any(), any(), any(), any()) } returns mockk()
        coEvery { credentials.getCustomerVectorDBConfigItem("CU-A") } returns null
        coEvery { credentials.getCustomerToolCredentials("CU-A", "WEB_SEARCH") } returns null
        coEvery { credentials.getCustomerVendorItems("CU-A") } returns emptyList()
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private suspend fun HttpResponse.code(): String? = json()["code"]?.jsonPrimitive?.content

    private suspend fun ApplicationTestBuilder.pull(
        deviceId: String = mac, since: String? = null, runner: String? = mac, again: String? = null,
    ): HttpResponse =
        client.get("/api/v1/devices/$deviceId/keys") {
            since?.let { parameter("since", it) }
            again?.let { parameter("again", it) }
            bearerAuth("CU-A")
            runner?.let { header(HttpHeaders.UserAgent, "Mozilla/5.0 GenflowlyDesktop/0.4.0 runner/$it") }
        }

    @Test
    fun `only the Mac itself may pull its keys`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/devices/$mac/keys").status)
        assertEquals(HttpStatusCode.Forbidden, pull(runner = null).status)
        assertEquals(HttpStatusCode.Forbidden, pull(runner = otherMac).status)
        assertEquals("DESKTOP_RUNNER_ID_INVALID", pull(deviceId = "not-a-runner-id", runner = mac).code())
        coVerify(exactly = 0) { devices.get(any(), any()) }
    }

    @Test
    fun `an unknown or revoked Mac gets nothing`() = testApplication {
        setUp()
        coEvery { devices.get("CU-A", mac) } returns null
        val missing = pull()
        assertEquals(HttpStatusCode.NotFound, missing.status)
        assertEquals("DEVICE_NOT_FOUND", missing.code())

        coEvery { devices.get("CU-A", mac) } returns record(revokedAt = "2026-12-24T11:30:00Z")
        val revoked = pull()
        assertEquals(HttpStatusCode.Forbidden, revoked.status)
        assertEquals("DEVICE_REVOKED", revoked.code())
        coVerify(exactly = 0) { engine.rewrap(any(), any(), any(), any()) }
    }

    @Test
    fun `every kind goes to the engine in one call and comes back with its time, where it was set and the blob`() = testApplication {
        setUp()
        coEvery { devices.get("CU-A", mac) } returns record()
        coEvery { credentials.getCustomerVendorItems("CU-A") } returns listOf(
            vendorRow("OPENAI", "enc-openai", updatedAt = "2026-12-20T00:00:00Z", setOn = "website"),
            vendorRow("VOYAGE", "enc-voyage", createdAt = "2026-12-01T00:00:00Z"),
            vendorRow("xai", "enc-xai", updatedAt = "2026-12-22T00:00:00Z", setOn = "Studio"),
            vendorRow("GEMINI", ""),
        )
        coEvery { credentials.getCustomerVectorDBConfigItem("CU-A") } returns mapOf(
            "vendor" to s("Zilliz"), "endpoint" to s("enc-endpoint"), "token" to s("enc-token"), "updatedAt" to s("2026-12-10T00:00:00Z"),
        )
        coEvery { credentials.getCustomerToolCredentials("CU-A", "WEB_SEARCH") } returns mapOf(
            "toolType" to s("WEB_SEARCH"), "credentials" to s("sealed:v1:abc"), "updatedAt" to s("2026-12-11T00:00:00Z"), "setOn" to s("website"),
        )
        val sent = slot<List<RewrapKey>>()
        coEvery { engine.rewrap("CU-A", mac, publicKey, capture(sent)) } answers {
            RewrapResponse(sent.captured.map { WrappedKey(it.kind, it.vendor, blob(it.kind, it.vendor)) })
        }

        val response = pull()

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            listOf(
                RewrapKey("llm", "OPENAI", "enc-openai", mapOf("customerId" to "CU-A", "vendor" to "OPENAI")),
                RewrapKey("embedding", "VOYAGE", "enc-voyage", mapOf("customerId" to "CU-A", "vendor" to "VOYAGE")),
                RewrapKey("llm", "xai", "enc-xai", mapOf("customerId" to "CU-A", "vendor" to "xai")),
                RewrapKey("vectordb", "Zilliz", "enc-token", endpoint = "enc-endpoint"),
                RewrapKey("search", "WEB_SEARCH", "sealed:v1:abc"),
            ),
            sent.captured,
        )
        val body = response.json()
        assertEquals("2026-12-24T12:00:00Z", body["now"]?.jsonPrimitive?.content)
        val keys = body["keys"]!!.jsonArray.map { it.jsonObject }
        assertEquals(
            listOf(
                listOf("llm", "OPENAI", "2026-12-20T00:00:00Z", "website"),
                listOf("embedding", "VOYAGE", "2026-12-01T00:00:00Z", "website"),
                listOf("llm", "xai", "2026-12-22T00:00:00Z", "Studio"),
                listOf("vectordb", "Zilliz", "2026-12-10T00:00:00Z", "website"),
                listOf("search", "WEB_SEARCH", "2026-12-11T00:00:00Z", "website"),
            ),
            keys.map { k -> listOf("kind", "vendor", "updatedAt", "setOn").map { k[it]!!.jsonPrimitive.content } },
        )
        assertEquals(0, body["undelivered"]!!.jsonArray.size)
        assertEquals("dk-1", keys[0]["blob"]!!.jsonObject["deviceKeyId"]?.jsonPrimitive?.content)
        assertNull(keys[0]["value"])
        coVerify(exactly = 1) { devices.recordDelivery("CU-A", mac, "llm", "OPENAI") }
        coVerify(exactly = 1) { devices.recordDelivery("CU-A", mac, "vectordb", "Zilliz") }
        coVerify(exactly = 5) { devices.recordDelivery("CU-A", mac, any(), any()) }
    }

    @Test
    fun `since narrows the pull to keys set after it, and nothing calls the engine when none were`() = testApplication {
        setUp()
        coEvery { devices.get("CU-A", mac) } returns record()
        coEvery { credentials.getCustomerVendorItems("CU-A") } returns listOf(
            vendorRow("OPENAI", "enc-openai", updatedAt = "2026-12-20T00:00:00Z"),
            vendorRow("CLAUDE", "enc-claude", updatedAt = "2026-12-23T00:00:00Z", setOn = "Studio"),
            vendorRow("HUGGINGFACE", "enc-hf"),
        )
        val sent = slot<List<RewrapKey>>()
        coEvery { engine.rewrap("CU-A", mac, publicKey, capture(sent)) } answers {
            RewrapResponse(sent.captured.map { WrappedKey(it.kind, it.vendor, blob(it.kind, it.vendor)) })
        }

        val narrowed = pull(since = "2026-12-21T00:00:00Z").json()
        assertEquals(listOf("CLAUDE"), narrowed["keys"]!!.jsonArray.map { it.jsonObject["vendor"]!!.jsonPrimitive.content })
        assertEquals(listOf("CLAUDE"), sent.captured.map { it.vendor })
        coVerify(exactly = 1) { devices.recordDelivery("CU-A", mac, "llm", "CLAUDE") }

        val none = pull(since = "2026-12-24T00:00:00Z").json()
        assertEquals(0, none["keys"]!!.jsonArray.size)
        assertEquals("2026-12-24T12:00:00Z", none["now"]?.jsonPrimitive?.content)
        coVerify(exactly = 1) { engine.rewrap(any(), any(), any(), any()) }

        assertEquals(HttpStatusCode.BadRequest, pull(since = "yesterday").status)
    }

    @Test
    fun `a key the engine could not re-wrap is left out and not audited, and an engine that is down is 503`() = testApplication {
        setUp()
        coEvery { devices.get("CU-A", mac) } returns record()
        coEvery { credentials.getCustomerVendorItems("CU-A") } returns listOf(
            vendorRow("OPENAI", "enc-openai", updatedAt = "2026-12-20T00:00:00Z"),
            vendorRow("xai", "enc-xai", updatedAt = "2026-12-20T00:00:00Z"),
        )
        coEvery { engine.rewrap("CU-A", mac, publicKey, any()) } returns RewrapResponse(listOf(WrappedKey("llm", "xai", blob("llm", "xai"))))
        val partial = pull().json()
        assertEquals(listOf("xai"), partial["keys"]!!.jsonArray.map { it.jsonObject["vendor"]!!.jsonPrimitive.content })
        assertEquals("""[{"kind":"llm","vendor":"OPENAI","updatedAt":"2026-12-20T00:00:00Z"}]""", partial["undelivered"].toString())
        coVerify(exactly = 0) { devices.recordDelivery("CU-A", mac, "llm", "OPENAI") }

        coEvery { engine.rewrap("CU-A", mac, publicKey, any()) } returns null
        val down = pull()
        assertEquals(HttpStatusCode.ServiceUnavailable, down.status)
        assertEquals("KEY_STORE_UNAVAILABLE", down.code())
    }

    @Test
    fun `a key named again is asked for whatever its time, and only the account's own`() = testApplication {
        setUp()
        coEvery { devices.get("CU-A", mac) } returns record()
        coEvery { credentials.getCustomerVendorItems("CU-A") } returns listOf(
            vendorRow("OPENAI", "enc-openai", updatedAt = "2026-12-20T00:00:00Z"),
            vendorRow("xai", "enc-xai", updatedAt = "2026-12-20T00:00:00Z"),
        )
        val sent = mutableListOf<List<RewrapKey>>()
        coEvery { engine.rewrap("CU-A", mac, publicKey, capture(sent)) } returns RewrapResponse(emptyList())

        val answer = pull(since = "2026-12-23T00:00:00Z", again = "llm/OPENAI,embedding/xai,search/WEB_SEARCH,,llm/CLAUDE").json()

        assertEquals(listOf("OPENAI"), sent.single().map { it.vendor })
        assertEquals(listOf("OPENAI"), answer["undelivered"]!!.jsonArray.map { it.jsonObject["vendor"]!!.jsonPrimitive.content })
        assertEquals(0, answer["keys"]!!.jsonArray.size)
        assertEquals(HttpStatusCode.BadRequest, pull(again = "a".repeat(2_001)).status)
        assertEquals(1, sent.size)
    }

    @Test
    fun `a vector DB connection sealed on the device goes to the engine as one document`() = testApplication {
        setUp()
        coEvery { devices.get("CU-A", mac) } returns record()
        coEvery { credentials.getCustomerVendorItems("CU-A") } returns emptyList()
        coEvery { credentials.getCustomerVectorDBConfigItem("CU-A") } returns mapOf(
            "vendor" to s("Zilliz"), "endpoint" to s("sealed:v1:doc"), "updatedAt" to s("2026-12-10T00:00:00Z"), "setOn" to s("Studio"),
        )
        coEvery { credentials.getCustomerToolCredentials("CU-A", "WEB_SEARCH") } returns null
        val sent = slot<List<RewrapKey>>()
        coEvery { engine.rewrap("CU-A", mac, publicKey, capture(sent)) } answers {
            RewrapResponse(sent.captured.map { WrappedKey(it.kind, it.vendor, blob(it.kind, it.vendor)) })
        }

        val response = pull()

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(listOf(RewrapKey("vectordb", "Zilliz", "sealed:v1:doc")), sent.captured)
        val key = response.json()["keys"]!!.jsonArray.single().jsonObject
        assertEquals("Studio", key["setOn"]?.jsonPrimitive?.content)
    }
}
