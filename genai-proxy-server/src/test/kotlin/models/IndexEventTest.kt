package com.genflowly.models

import com.genflowly.config.IndexConfig
import com.genflowly.service.EmbeddingPath
import java.io.File
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** The messages of the index-events queue, against the file that the indexer's own tests read. */
class IndexEventTest {
    private val at = Instant.parse("2026-12-27T17:00:00Z")
    private val customer = "CU-1a2b3c"
    private val fixture = Json.parseToJsonElement(File("../encoding-server/tests/fixtures/index_events.json").readText()).jsonObject

    private val ours = mapOf(
        "an exchange of a conversation was saved" to IndexEvent.savedExchange(customer, "conv-0001", "msg-0002", at),
        "a memory was saved" to IndexEvent.saved(customer, IndexKind.MEMORY, "MEM#0001", at.plusMillis(250)),
        "an instruction was saved" to IndexEvent.saved(customer, IndexKind.INSTRUCTION, "ins-0001", at),
        "a part was saved" to IndexEvent.saved(customer, IndexKind.PART, "part-0001", at),
        "a memory was deleted" to IndexEvent.deleted(customer, IndexKind.MEMORY, "MEM#0001", at),
        "a whole conversation was deleted" to IndexEvent.deletedConversation(customer, "conv-0001", at),
        "delete my indexed chats" to IndexEvent(IndexEventType.DELETE_VECTORS, customer, IndexKind.CONVERSATION, occurredAt = at),
        "the customer was deleted" to IndexEvent(IndexEventType.DELETE_CUSTOMER, customer, occurredAt = at),
        "a key was added or the model changed: every kind" to IndexEvent(IndexEventType.QUEUE_MISSING, customer, occurredAt = at),
        "index my chats was turned on: one kind" to IndexEvent(IndexEventType.QUEUE_MISSING, customer, IndexKind.CONVERSATION, occurredAt = at),
        "the customer asks for their older items to be embedded again: every kind" to IndexEvent(IndexEventType.REINDEX, customer, occurredAt = at),
        "an admin asks for a reindex: one kind" to IndexEvent(IndexEventType.REINDEX, customer, IndexKind.CONVERSATION, occurredAt = at),
    )

    /** What the proxy may send and has no reason to: single exchanges are never deleted, and a chat never leaves the archive. */
    private val notSent = setOf(
        "one exchange of a conversation was deleted", "a chat is taken out of the archive: a reindex of its exchanges",
    )

    @Test
    fun `every message the proxy sends is one the indexer takes`() {
        val expected = fixture.getValue("valid").jsonArray.map { it.jsonObject }
            .filter { it.getValue("sender").jsonPrimitive.content == "proxy" }
            .associate { it.getValue("name").jsonPrimitive.content to it.getValue("message").jsonObject }

        assertEquals(expected.keys - notSent, ours.keys)
        for ((name, event) in ours) {
            assertTrue(event.isValid, name)
            assertEquals(expected.getValue(name), Json.parseToJsonElement(event.toJson()) as JsonObject, name)
        }
    }

    @Test
    fun `an event is known again by its subject, whatever its ids hold`() {
        val odd = IndexEvent.savedExchange(customer, "a|b%7Cc", "%25|", at)
        for (event in ours.values + odd) assertEquals(event, IndexEvent.of(event.customerId, event.subject, event.occurredAt))
        assertEquals((ours.values + odd).size, (ours.values + odd).map { it.subject }.distinct().size)
        assertNull(IndexEvent.of(customer, "archive|||", at))
        assertNull(IndexEvent.of(customer, "", at))
    }

    @Test
    fun `what the indexer would refuse isn't sent`() {
        for (id in listOf("", "PUB LIC", "batch-off:voyage/voyage-4-large", "a".repeat(65), "System"))
            assertFalse(IndexEvent.saved(id, IndexKind.PART, "p", at).isValid, id)
        for (key in listOf("", "MEM#\u0000", "MEM#\ud83d", "ü".repeat(513)))
            assertFalse(IndexEvent.saved(customer, IndexKind.MEMORY, key, at).isValid)
        assertTrue(IndexEvent.saved(customer, IndexKind.MEMORY, "ü".repeat(512), at).isValid)
    }

    @Test
    fun `a stage has an index once it is set up, and one with half its settings doesn't start`() {
        val set = mapOf("INDEX_SET_UP" to "done", "INDEX_EVENTS_QUEUE" to " events ", "INDEX_QUEUE_TABLE" to "table", "INDEX_STATUS_FUNCTION" to "status", "AWS_REGION" to "us-east-1", "AWS_ACCOUNT_ID" to "111111111111")
        val on = IndexConfig("https://sqs.us-east-1.amazonaws.com/111111111111/events", "table", "status")
        assertEquals(on, IndexConfig.fromEnv(set::get))
        assertNull(IndexConfig.fromEnv { null })
        assertNull(IndexConfig.fromEnv((set + ("INDEX_EVENTS_QUEUE" to ""))::get))
        for (notYet in listOf(set - "INDEX_SET_UP", set + ("INDEX_SET_UP" to " "))) {
            assertNull(IndexConfig.fromEnv(notYet::get))
            assertNull(IndexConfig.fromEnv((notYet + ("INDEX_SAVES" to "on"))::get), "the queue is named and nothing is sent")
        }
        for (other in listOf("Done", "true", "no")) assertFailsWith<IllegalStateException>(other) { IndexConfig.fromEnv((set + ("INDEX_SET_UP" to other))::get) }
        for (name in set.keys - setOf("INDEX_SET_UP", "INDEX_EVENTS_QUEUE")) assertFailsWith<IllegalStateException>(name) { IndexConfig.fromEnv((set - name)::get) }

        val back = IndexConfig.fromEnv((set + ("INDEX_SAVES" to "off"))::get)
        assertEquals(on.copy(takesSaves = false), back)
        assertEquals(listOf(true, false, false), listOf(on, back, null).map { EmbeddingPath(it).byTheIndex }, "the collections take over, and the queue still hears of deletions")
        assertFailsWith<IllegalStateException> { IndexConfig.fromEnv((set + ("INDEX_SAVES" to "of"))::get) }
    }

    /** A stage names its own queue; the names are those of index-data-stack.ts and index-lambda-stack.ts in encoding-server-cdk/lib. */
    @Test
    fun `each stage's file names its own queue and table`() {
        for ((stage, file) in mapOf("development" to "fly.toml", "production" to "fly.production.toml")) {
            val set = Regex("""(?m)^  (INDEX_\w+) = "(.*)"$""").findAll(File(file).readText()).associate { it.groupValues[1] to it.groupValues[2] }
            assertEquals("encoding-service-$stage-index-events", set["INDEX_EVENTS_QUEUE"], file)
            assertTrue(set["INDEX_SAVES"] in setOf("on", "off"), file)
            assertFalse("INDEX_SET_UP" in set, "$file: only a deploy that has proven the index says so")
            assertEquals("encoding-service-$stage-embedding-queue", set["INDEX_QUEUE_TABLE"], file)
            assertEquals("encoding-service-$stage-index-status-lambda", set["INDEX_STATUS_FUNCTION"], file)
        }
    }
}
