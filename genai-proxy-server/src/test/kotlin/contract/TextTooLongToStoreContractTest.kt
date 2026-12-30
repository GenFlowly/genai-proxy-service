package com.genflowly.contract

import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.activity.part.registerPartRoutes
import com.genflowly.activity.versioning.registerVersioningRoutes
import com.genflowly.lane.InstructionsStack
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.VersionedType.PART
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.PartService
import com.genflowly.service.PartSnapshot
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.put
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
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Tag
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * A text under its limit in characters that takes more bytes than a row holds, on DynamoDB Local, which refuses it itself
 * (UA-868): the person is told that it is too long, and nothing of it is kept.
 */
@Tag("contract")
class TextTooLongToStoreContractTest {

    private val me = "CU-ada"
    private val stranger = "CU-mallory"
    private val stack by lazy { InstructionsStack() }
    private val profiles = mockk<CustomerProfileService>(relaxed = true)

    /** Three bytes a letter. */
    private val tooLong = "長".repeat(200_000).also { assertTrue(it.length < PartService.MAX_TEXT_CHARS) }

    @BeforeTest
    fun setUp() = InstructionsStack.recreateTables()

    private fun ApplicationTestBuilder.routes() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing {
            registerPartRoutes(stack.parts, stack.versioning, mockk(), profiles)
            registerVersioningRoutes(stack.versioning, profiles)
        }
    }

    private suspend fun ApplicationTestBuilder.saveDraft(who: String, id: String, rev: Long?) = client.put("/api/v1/versioning/parts/$id/draft") {
        bearerAuth(who)
        contentType(ContentType.Application.Json)
        setBody(Json.encodeToString(SaveDraftRequest.serializer(), SaveDraftRequest(1, rev, PartSnapshot("Citations", tooLong).toJson())))
    }

    private suspend fun ApplicationTestBuilder.create(path: String) = client.post(path) {
        bearerAuth(me)
        contentType(ContentType.Application.Json)
        setBody(buildJsonObject { put("name", "Citations"); put("text", tooLong) }.toString())
    }

    private suspend fun assertTooLong(response: HttpResponse) {
        assertEquals(HttpStatusCode.PayloadTooLarge, response.status, response.bodyAsText())
        assertEquals("ITEM_TOO_LARGE", Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content)
    }

    @Test
    fun `a draft that is too long is refused with a message, and the one saved before stays`() = testApplication {
        routes()
        val id = stack.parts.createPart(me, "Citations", "one").id
        assertTooLong(saveDraft(me, id, null))
        val rev = stack.versioning.saveDraft(me, PART, id, SaveDraftRequest(1, null, PartSnapshot("Citations", "two").toJson())).draft!!.rev
        val before = stack.versioning.draft(me, PART, id)

        assertTooLong(saveDraft(me, id, rev))

        assertEquals(before, stack.versioning.draft(me, PART, id))
        assertEquals(HttpStatusCode.NotFound, saveDraft(stranger, id, rev).status)
    }

    @Test
    fun `a new part that is too long is refused with a message and leaves nothing behind`() = testApplication {
        routes()

        listOf("/api/v1/part", "/api/v1/part/draft").forEach { assertTooLong(create(it)) }

        listOf(PART_TABLE, ENTITY_VERSIONS_TABLE).forEach { table ->
            assertEquals(0, DynamoDbLocal.client.scan { it.tableName(table) }.count(), table)
        }
    }
}
