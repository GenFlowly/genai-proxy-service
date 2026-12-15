package com.genflowly.models.retrieval

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File

/**
 * Every request a run can publish (resources/hitl, copies of the retrieval
 * server's tests/fixtures/hitl) reaches the apps exactly as the run sent it:
 * parsed from the run's event, then framed for the client, every field the
 * same. The apps read `request_id`, `content` and `args` from it, so the proxy
 * must never reshape it.
 */
class HitlContractTest {

    private val json = Json { ignoreUnknownKeys = true }

    private val requests: Map<String, JsonObject> =
        File(javaClass.getResource("/hitl/request_approval_round1.json")!!.toURI()).parentFile
            .listFiles { f -> f.name.startsWith("request_") && f.name.endsWith(".json") }!!
            .sortedBy { it.name }
            .associate { it.name to json.parseToJsonElement(it.readText()).jsonObject }

    @Test
    fun `every kind of pause is in the contract`() {
        assertEquals(
            setOf("approval", "tool_approval", "ask_user", "human_input"),
            requests.values.map { it["type"].toString().trim('"') }.toSet(),
        )
    }

    @Test
    fun `every request reaches the client unchanged`() {
        for ((name, request) in requests) {
            val chunk = parseRetrievalEvent(JsonObject(mapOf("awaiting_input" to request)))
            assertTrue(chunk is StreamChunk.AwaitingInput, name)
            val frame = json.parseToJsonElement((chunk as StreamChunk.AwaitingInput).toNdjsonFrame()!!).jsonObject
            assertEquals("ai", frame["t"].toString().trim('"'), name)
            assertEquals(request, frame["v"], name)
        }
    }

    @Test
    fun `a log line names the request, never the draft, arguments or question it shows`() {
        for ((name, request) in requests) {
            val chunk = parseRetrievalEvent(JsonObject(mapOf("awaiting_input" to request))) as StreamChunk.AwaitingInput
            val field = { key: String -> request[key]?.jsonPrimitive?.content }
            assertEquals("type=${field("type")} request_id=${field("request_id")}", chunk.logSummary(), name)
        }
    }
}
