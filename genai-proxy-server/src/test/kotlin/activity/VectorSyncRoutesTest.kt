package com.genflowly.activity

import com.genflowly.activity.sync.registerVectorSyncRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.EmbeddingVendor
import com.genflowly.providers.EngineReply
import com.genflowly.providers.EngineVectorsClient
import com.genflowly.service.AccountEmbeddingModel
import com.genflowly.service.AccountEmbeddingModelService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.EmbeddingPath
import com.genflowly.service.ReadableItems
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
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
import io.mockk.slot
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * UA-637: a Mac asks which model the account embeds with and pushes the vectors it made on it; the
 * proxy caps the push, refuses another model's vectors, and relays the engine's own answers.
 */
class VectorSyncRoutesTest {

    private val engine = mockk<EngineVectorsClient>()
    private val accountModel = mockk<AccountEmbeddingModelService>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true)
    private val voyage = AccountEmbeddingModel(EmbeddingVendor.VOYAGE, "voyage-4-large")

    private fun ApplicationTestBuilder.setUp(maxRows: Int = 200, indexChats: Boolean = true, readableItems: ReadableItems = ReadableItems { _, _, ids -> ids.toSet() }, byTheIndex: Boolean = false) {
        coEvery { profiles.indexesChats("CU-A") } returns indexChats
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerVectorSyncRoutes(engine, accountModel, profiles, readableItems, maxRows, EmbeddingPath(byTheIndex)) }
    }

    private suspend fun HttpResponse.json() = Json.parseToJsonElement(bodyAsText()).jsonObject
    private suspend fun HttpResponse.code() = json()["code"]?.jsonPrimitive?.content

    private suspend fun ApplicationTestBuilder.post(path: String, body: String) = client.post(path) {
        bearerAuth("CU-A")
        contentType(ContentType.Application.Json)
        setBody(body)
    }

    private fun push(rows: Int, model: String = "voyage/voyage-4-large") =
        """{"model":"$model","modelRevision":null,"chunkParams":{"chunker":"paragraph-pack/v1"},"rows":[""" +
            (1..rows).joinToString(",") { """{"id":"message:M$it#0","itemId":"M$it","chunk":0,"dataType":"conversation","text":"t","metadata":{},"vector":[0.1]}""" } +
            "]}"

    @Test
    fun `the account's model is answered, null fields without an embedding key`() = testApplication {
        setUp()
        coEvery { accountModel.resolve("CU-A") } returns voyage andThen null

        val with = client.get("/api/v1/sync/embedding-model") { bearerAuth("CU-A") }.json()
        assertEquals(listOf("voyage/voyage-4-large", "VOYAGE", "voyage-4-large"),
            listOf("model", "vendor", "modelName").map { with[it]?.jsonPrimitive?.content })

        val without = client.get("/api/v1/sync/embedding-model") { bearerAuth("CU-A") }.json()
        assertEquals(listOf(null, null, null), listOf("model", "vendor", "modelName").map { without[it]?.jsonPrimitive?.contentOrNullable() })
        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/sync/embedding-model").status)
    }

    @Test
    fun `a push on the account's model is relayed as it is, the engine's answer too`() = testApplication {
        setUp()
        coEvery { accountModel.resolve("CU-A") } returns voyage
        val body = slot<String>()
        coEvery { engine.upsert("CU-A", capture(body)) } returns EngineReply(200, """{"upserted":2}""")

        val response = post("/api/v1/sync/vectors", push(2))

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("""{"upserted":2}""", response.bodyAsText())
        assertEquals(push(2), body.captured)
    }

    @Test
    fun `where the index embeds, a Mac's vectors are taken as sent and stored nowhere, and its deletions still go through`() = testApplication {
        setUp(byTheIndex = true)
        coEvery { accountModel.resolve("CU-A") } returns voyage
        coEvery { engine.delete("CU-A", any()) } returns EngineReply(200, """{"deleted":1}""")

        val pushed = post("/api/v1/sync/vectors", push(2))
        assertEquals(HttpStatusCode.OK to """{"upserted":0}""", pushed.status to pushed.bodyAsText())
        coVerify(exactly = 0) { engine.upsert(any(), any()) }

        assertEquals("""{"deleted":1}""", post("/api/v1/sync/vectors/delete", """{"model":"voyage/voyage-4-large","itemIds":["M1"]}""").bodyAsText())
    }

    private fun row(dataType: String?, id: String) =
        """{"id":"$id#0","itemId":"$id","chunk":0,${dataType?.let { "\"dataType\":\"$it\"," }.orEmpty()}"text":"text of $id","metadata":{},"vector":[0.1]}"""

    private fun pushOf(vararg rows: String) =
        """{"model":"voyage/voyage-4-large","modelRevision":null,"chunkParams":{"chunker":"paragraph-pack/v1"},"rows":[${rows.joinToString(",")}]}"""

    @Test
    fun `chats stay out of the vector DB unless the customer indexes them, the other kinds go (UA-793)`() {
        testApplication {
            setUp(indexChats = false)
            coEvery { accountModel.resolve("CU-A") } returns voyage
            val body = slot<String>()
            coEvery { engine.upsert("CU-A", capture(body)) } returns EngineReply(200, """{"upserted":3}""")

            val response = post("/api/v1/sync/vectors", pushOf(row("conversation", "M1"), row("memory", "MEM1"),
                row("instructions", "I1"), row("conversation", "M2"), row("parts", "P1")))

            assertEquals(HttpStatusCode.OK, response.status)
            val sent = Json.parseToJsonElement(body.captured).jsonObject
            assertEquals(listOf("MEM1", "I1", "P1"), sent["rows"]!!.jsonArray.map { it.jsonObject["itemId"]!!.jsonPrimitive.content })
            assertEquals(Json.parseToJsonElement(pushOf()).jsonObject - "rows", sent - "rows")
            assertTrue("text of M" !in body.captured.replace("text of MEM1", ""), body.captured)
        }
    }

    @Test
    fun `a push of chats alone never reaches the engine without the opt-in`() = testApplication {
        setUp(indexChats = false)
        coEvery { accountModel.resolve("CU-A") } returns voyage

        val response = post("/api/v1/sync/vectors", push(2))

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("""{"upserted":0}""", response.bodyAsText())
        coVerify(exactly = 0) { engine.upsert(any(), any()) }
    }

    @Test
    fun `a row of no known kind counts as a chat`() = testApplication {
        setUp(indexChats = false)
        coEvery { accountModel.resolve("CU-A") } returns voyage

        for (rows in listOf(row("conversation", "M1"), row("Conversation", "M1"), row("message", "M1"), row(null, "M1"), "7")) {
            assertEquals("""{"upserted":0}""", post("/api/v1/sync/vectors", pushOf(rows)).bodyAsText(), rows)
        }
        coVerify(exactly = 0) { engine.upsert(any(), any()) }
    }

    @Test
    fun `a preference that can't be read is 503, so the Mac keeps the rows, and nothing leaves (UA-799)`() = testApplication {
        setUp()
        coEvery { profiles.indexesChats("CU-A") } throws IllegalStateException("throttled")
        coEvery { accountModel.resolve("CU-A") } returns voyage
        coEvery { engine.upsert("CU-A", any()) } returns EngineReply(200, """{"upserted":1}""")

        for (rows in listOf(arrayOf(row("conversation", "M1")), arrayOf(row("memory", "MEM1"), row("conversation", "M1")))) {
            val refused = post("/api/v1/sync/vectors", pushOf(*rows))
            assertEquals(HttpStatusCode.ServiceUnavailable, refused.status)
            assertEquals("DESKTOP_UNAVAILABLE", refused.code())
            assertTrue("throttled" !in refused.bodyAsText())
        }
        coVerify(exactly = 0) { engine.upsert(any(), any()) }

        assertEquals(HttpStatusCode.OK, post("/api/v1/sync/vectors", pushOf(row("memory", "MEM1"))).status, "a push without chats needs no preference")
    }

    /** What CU-A may read, per kind; nobody else may read any of it. */
    private val ofA = ReadableItems { customerId, kind, ids ->
        ids.filter { it in mapOf("CU-A" to mapOf("instructions" to setOf("I1"), "parts" to setOf("P1")))[customerId].orEmpty()[kind].orEmpty() }.toSet()
    }

    @Test
    fun `an instruction or a part the account may not read is left out, the rest of the push goes`() = testApplication {
        setUp(readableItems = ofA)
        coEvery { accountModel.resolve("CU-A") } returns voyage
        val body = slot<String>()
        coEvery { engine.upsert("CU-A", capture(body)) } returns EngineReply(200, """{"upserted":4}""")

        val response = post("/api/v1/sync/vectors", pushOf(row("instructions", "I1"), row("instructions", "I2"), row("conversation", "M1"),
            row("parts", "P1"), row("parts", "P2"), row("parts", "I1"), row("memory", "I2")))

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("""{"upserted":4}""", response.bodyAsText())
        val sent = Json.parseToJsonElement(body.captured).jsonObject
        assertEquals(listOf("instructions" to "I1", "conversation" to "M1", "parts" to "P1", "memory" to "I2"),
            sent["rows"]!!.jsonArray.map { it.jsonObject }.map { it["dataType"]!!.jsonPrimitive.content to it["itemId"]!!.jsonPrimitive.content })
        assertEquals(Json.parseToJsonElement(pushOf()).jsonObject - "rows", sent - "rows")
    }

    @Test
    fun `a shared item is taken while it is shared, and left out of the next push after that`() = testApplication {
        val shared = mutableSetOf("I2")
        setUp(readableItems = { _, _, ids -> ids.filter { it in shared }.toSet() })
        coEvery { accountModel.resolve("CU-A") } returns voyage
        val body = slot<String>()
        coEvery { engine.upsert("CU-A", capture(body)) } returns EngineReply(200, """{"upserted":1}""")

        assertEquals("""{"upserted":1}""", post("/api/v1/sync/vectors", pushOf(row("instructions", "I2"))).bodyAsText())
        assertEquals(pushOf(row("instructions", "I2")), body.captured)

        shared.clear()
        val after = post("/api/v1/sync/vectors", pushOf(row("instructions", "I2")))
        assertEquals(HttpStatusCode.OK, after.status)
        assertEquals("""{"upserted":0}""", after.bodyAsText())
        coVerify(exactly = 1) { engine.upsert(any(), any()) }
    }

    @Test
    fun `a push of nothing it may read is a 200 that stored none, which a released Mac app doesn't send again`() = testApplication {
        setUp(readableItems = ofA)
        coEvery { accountModel.resolve("CU-A") } returns voyage

        for (rows in listOf(arrayOf(row("instructions", "I2"), row("parts", "P2")), arrayOf("""{"id":"x","dataType":"parts"}"""))) {
            val response = post("/api/v1/sync/vectors", pushOf(*rows))
            assertEquals(HttpStatusCode.OK, response.status)
            assertEquals("""{"upserted":0}""", response.bodyAsText())
        }
        coVerify(exactly = 0) { engine.upsert(any(), any()) }
    }

    @Test
    fun `whether an item may be read isn't known is 503, so the Mac keeps the rows, and nothing leaves`() = testApplication {
        setUp(readableItems = { _, _, _ -> throw IllegalStateException("throttled") })
        coEvery { accountModel.resolve("CU-A") } returns voyage
        coEvery { engine.upsert("CU-A", any()) } returns EngineReply(200, """{"upserted":1}""")

        val refused = post("/api/v1/sync/vectors", pushOf(row("memory", "MEM1"), row("parts", "P1")))
        assertEquals(HttpStatusCode.ServiceUnavailable, refused.status)
        assertEquals("DESKTOP_UNAVAILABLE", refused.code())
        assertTrue("throttled" !in refused.bodyAsText())
        coVerify(exactly = 0) { engine.upsert(any(), any()) }

        assertEquals(HttpStatusCode.OK, post("/api/v1/sync/vectors", pushOf(row("memory", "MEM1"))).status, "a push without items needs no look-up")
    }

    @Test
    fun `another model's vectors are refused and nothing reaches the engine`() = testApplication {
        setUp()
        coEvery { accountModel.resolve("CU-A") } returns voyage andThen null

        val other = post("/api/v1/sync/vectors", push(1, model = "openai/text-embedding-3-small"))
        assertEquals(HttpStatusCode.Conflict, other.status)
        assertEquals("SYNC_EMBEDDING_MODEL_MISMATCH", other.code())
        assertEquals("voyage/voyage-4-large", other.json()["params"]!!.jsonObject["expected"]!!.jsonPrimitive.content)

        val keyless = post("/api/v1/sync/vectors/delete", """{"model":"voyage/voyage-4-large","itemIds":["M1"]}""")
        assertEquals("SYNC_EMBEDDING_MODEL_MISMATCH", keyless.code())
        coVerify(exactly = 0) { engine.upsert(any(), any()); engine.delete(any(), any()) }
    }

    @Test
    fun `too many rows and a body that isn't one are refused before the model is looked up`() = testApplication {
        setUp(maxRows = 2)
        val tooMany = post("/api/v1/sync/vectors", push(3))
        assertEquals(HttpStatusCode.PayloadTooLarge, tooMany.status)
        assertEquals("SYNC_VECTORS_TOO_MANY", tooMany.code())
        assertEquals("2", tooMany.json()["params"]!!.jsonObject["maxRows"]!!.jsonPrimitive.content)
        assertEquals(HttpStatusCode.BadRequest, post("/api/v1/sync/vectors", "[]").status)
        assertEquals(HttpStatusCode.BadRequest, post("/api/v1/sync/vectors", """{"model":"voyage/voyage-4-large"}""").status)
        coVerify(exactly = 0) { accountModel.resolve(any()) }
    }

    @Test
    fun `the engine's refusals pass through and an unreachable engine is 503`() = testApplication {
        setUp()
        coEvery { accountModel.resolve("CU-A") } returns voyage
        coEvery { engine.upsert("CU-A", any()) } returns EngineReply(409, """{"code":"VECTORS_COLLECTION_STALE"}""") andThen EngineReply(503, "")
        coEvery { engine.delete("CU-A", any()) } returns EngineReply(200, """{"deleted":1}""")

        val stale = post("/api/v1/sync/vectors", push(1))
        assertEquals(HttpStatusCode.Conflict, stale.status)
        assertEquals("VECTORS_COLLECTION_STALE", stale.code())
        assertEquals(HttpStatusCode.ServiceUnavailable, post("/api/v1/sync/vectors", push(1)).status)

        val deleted = post("/api/v1/sync/vectors/delete", """{"model":"voyage/voyage-4-large","itemIds":["M1"]}""")
        assertEquals("""{"deleted":1}""", deleted.bodyAsText())
    }

    @Test
    fun `an engine refusal is rebuilt from its code, never relayed as it came (UA-715)`() = testApplication {
        setUp()
        coEvery { accountModel.resolve("CU-A") } returns voyage
        coEvery { engine.upsert("CU-A", any()) } returns
            EngineReply(413, """{"code":"VECTORS_TOO_MANY_ROWS","params":{"max":"200","stack":"Traceback at /app/engine.py"},"error":"Table Vectors at 10.0.0.5"}""") andThen
            EngineReply(400, """{"code":"SOMETHING_INTERNAL","detail":"KeyError: 'customer_id'"}""") andThen
            EngineReply(409, "Traceback (most recent call last): sk-live...")

        val tooMany = post("/api/v1/sync/vectors", push(1))
        val tooManyBody = tooMany.bodyAsText()
        assertEquals(HttpStatusCode.PayloadTooLarge, tooMany.status)
        assertEquals("VECTORS_TOO_MANY_ROWS", tooMany.code())
        assertTrue("\"max\":\"200\"" in tooManyBody, tooManyBody)
        listOf("Traceback", "10.0.0.5", "stack").forEach { assertTrue(it !in tooManyBody, tooManyBody) }

        val unknown = post("/api/v1/sync/vectors", push(1))
        assertEquals(HttpStatusCode.BadRequest, unknown.status)
        assertEquals("INVALID_REQUEST", unknown.code())
        assertTrue("KeyError" !in unknown.bodyAsText())

        val notJson = post("/api/v1/sync/vectors", push(1))
        assertEquals(HttpStatusCode.Conflict, notJson.status)
        assertEquals("INVALID_REQUEST", notJson.code())
        assertTrue("Traceback" !in notJson.bodyAsText())
    }

    private fun kotlinx.serialization.json.JsonPrimitive.contentOrNullable(): String? = if (this is kotlinx.serialization.json.JsonNull) null else content
}
