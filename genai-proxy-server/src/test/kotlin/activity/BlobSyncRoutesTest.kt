package com.genflowly.activity

import com.genflowly.activity.sync.MAX_SYNC_BLOB_KEYS
import com.genflowly.activity.sync.registerBlobSyncRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.AttachmentObjectInfo
import com.genflowly.providers.S3Provider
import com.genflowly.service.AttachmentService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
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
import java.time.Duration
import java.time.Instant
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The Mac's blob sync route over a faked S3: the sign-in, the ownership of every key, the cap,
 * and the answer's shape (a PUT for what the bucket lacks, a GET for what it has, the rest missing).
 */
class BlobSyncRoutesTest {

    private val s3 = mockk<S3Provider>()
    private val service = AttachmentService(s3)
    private val held = "customers/CU-A/attachments/11111111-1111-4111-8111-111111111111"
    private val lacking = "customers/CU-A/attachments/22222222-2222-4222-8222-222222222222"
    private val gone = "customers/CU-A/attachments/33333333-3333-4333-8333-333333333333"

    init {
        coEvery { s3.head(held) } returns AttachmentObjectInfo(10, "image/png")
        coEvery { s3.head(lacking) } returns null
        coEvery { s3.head(gone) } returns null
        coEvery { s3.presignPut(any(), null, any()) } answers { "https://s3.example/${firstArg<String>()}?put" }
        coEvery { s3.presignGet(any(), any()) } answers { "https://s3.example/${firstArg<String>()}?get" }
    }

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerBlobSyncRoutes(service, mockk<CustomerProfileService>(relaxed = true), Duration.ofMinutes(10)) }
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private suspend fun HttpResponse.code(): String? = json()["code"]?.jsonPrimitive?.content

    private suspend fun ApplicationTestBuilder.ask(body: String, signedIn: Boolean = true) = client.post("/api/v1/sync/blobs") {
        if (signedIn) bearerAuth("CU-A")
        contentType(ContentType.Application.Json)
        setBody(body)
    }

    @Test
    fun `needs a sign-in`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Unauthorized, ask("""{"put":[]}""", signedIn = false).status)
    }

    @Test
    fun `answers a PUT for what the bucket lacks, a GET for what it has, and the rest as missing`() = testApplication {
        setUp()
        val before = Instant.now()
        val response = ask("""{"put":["$held","$lacking"],"get":["$held","$gone"]}""")
        assertEquals(HttpStatusCode.OK, response.status)
        val reply = response.json()
        assertEquals(mapOf(lacking to "https://s3.example/$lacking?put"), reply["put"]!!.jsonObject.mapValues { it.value.jsonPrimitive.content })
        assertEquals(mapOf(held to "https://s3.example/$held?get"), reply["get"]!!.jsonObject.mapValues { it.value.jsonPrimitive.content })
        assertEquals(listOf(gone), reply["missing"]!!.jsonArray.map { it.jsonPrimitive.content })
        val expiresAt = Instant.parse(reply["expiresAt"]!!.jsonPrimitive.content)
        assertTrue(expiresAt >= before.plus(Duration.ofMinutes(10)).minusSeconds(5) && expiresAt <= Instant.now().plus(Duration.ofMinutes(10)))
        coVerify(exactly = 1) { s3.presignPut(lacking, null, Duration.ofMinutes(10)) }
        coVerify(exactly = 1) { s3.presignGet(held, Duration.ofMinutes(10)) }
        coVerify(exactly = 1) { s3.head(held) }
    }

    @Test
    fun `a key outside the account's prefix is refused before anything is signed`() = testApplication {
        setUp()
        for (key in listOf("customers/CU-B/attachments/x", "customers/CU-A/../CU-B/attachments/x", "releases.json", "customers/CU-A//x")) {
            val response = ask("""{"get":["$held"],"put":["$key"]}""")
            assertEquals(HttpStatusCode.Forbidden, response.status, key)
            assertEquals("SYNC_FORBIDDEN", response.code(), key)
        }
        coVerify(exactly = 0) { s3.presignPut(any(), any(), any()) }
        coVerify(exactly = 0) { s3.presignGet(any(), any()) }
    }

    @Test
    fun `more than the cap of keys in all is too large, and a body that isn't lists of keys is refused`() = testApplication {
        setUp()
        val keys = (1..MAX_SYNC_BLOB_KEYS).joinToString(",") { "\"customers/CU-A/attachments/$it\"" }
        val response = ask("""{"put":[$keys],"get":["$held"]}""")
        assertEquals(HttpStatusCode.PayloadTooLarge, response.status)
        assertEquals("SYNC_TOO_LARGE", response.code())
        assertEquals(HttpStatusCode.BadRequest, ask("""{"put":"$held"}""").status)
        assertEquals(HttpStatusCode.BadRequest, ask("""{"put":[1]}""").status)
        assertEquals(HttpStatusCode.BadRequest, ask("not json").status)
        val empty = ask("{}")
        assertEquals(HttpStatusCode.OK, empty.status)
        assertEquals(0, empty.json()["put"]!!.jsonObject.size)
    }
}
