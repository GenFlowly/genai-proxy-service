package com.genflowly.contract

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AttachmentRef
import com.genflowly.models.ContextSettings
import com.genflowly.models.Message
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.models.retrieval.ModelUsage
import com.genflowly.models.retrieval.NdjsonFramer
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.repository.ContextSnapshot
import com.genflowly.repository.TurnIds
import com.genflowly.service.ChatKeyResolver
import com.genflowly.service.ContextEstimate
import com.genflowly.service.ContextWindowBuilder
import com.genflowly.service.CostCalculationService
import com.genflowly.service.ModelCatalogService
import com.genflowly.service.SnapshotDoc
import com.genflowly.service.SnapshotTimelineLine
import com.genflowly.service.TokenUsageBreakdown
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The turn-semantics fixtures (src/test/resources/turn-semantics, UA-588) held
 * against the Kotlin code they were taken from. The Python engine's suite
 * (retrieval-server/tests/test_turn_semantics_fixtures.py) runs the same
 * files against its own implementation, so while both paths are live a change
 * to either side fails the other's suite. Change a fixture only together with
 * both implementations.
 */
class TurnSemanticsFixturesTest {

    private fun fixture(name: String): JsonObject =
        Json.parseToJsonElement(javaClass.getResourceAsStream("/turn-semantics/$name")!!.bufferedReader().readText()).jsonObject

    private fun JsonObject.cases(key: String = "cases"): List<JsonObject> = this[key]!!.jsonArray.map { it.jsonObject }

    private fun JsonObject.str(key: String): String? = (this[key] as? JsonElement)?.takeIf { it !is JsonNull }?.jsonPrimitive?.contentOrNull

    private fun JsonObject.int(key: String): Int? = (this[key] as? JsonElement)?.takeIf { it !is JsonNull }?.jsonPrimitive?.intOrNull

    private fun JsonObject.name(): String = str("name")!!

    @Test
    fun `frames`() {
        for (case in fixture("frames.json").cases()) {
            val framer = NdjsonFramer()
            val written = case["chunks"]!!.jsonArray.mapNotNull { framer.frame(chunk(it.jsonObject)) }.toMutableList()
            case["done"]?.jsonObject?.let { done ->
                written += framer.done(done.str("status")!!, done["error"]?.jsonObject?.let { errorChunk(it) })
            }
            assertEquals(case["frames"]!!.jsonArray.map { it.jsonPrimitive.content }, written, case.name())
        }
    }

    @Test
    fun `scrub`() {
        for (case in fixture("scrub.json").cases()) {
            val out = ChatKeyResolver.scrub(chunk(case["chunk"]!!.jsonObject))
            val expected = chunk(case["expect"]!!.jsonObject)
            if (expected is StreamChunk.Activity && out is StreamChunk.Activity) {
                assertEquals(Json.parseToJsonElement(expected.json), Json.parseToJsonElement(out.json), case.name())
            } else {
                assertEquals(expected, out, case.name())
            }
        }
    }

    @Test
    fun `cost`() = runTest {
        val file = fixture("cost.json")
        val catalog = mockk<ModelCatalogService>()
        coEvery { catalog.getCatalogEntry(any(), any()) } returns null
        for ((key, rates) in file["catalog"]!!.jsonObject) {
            val (vendor, model) = key.split("/", limit = 2)
            val r = rates.jsonObject
            fun rate(name: String) = r[name]?.jsonPrimitive?.doubleOrNull
            coEvery { catalog.getCatalogEntry(AIVendor.of(vendor), model) } returns ModelCatalogEntry(
                model, null, null,
                inputCostPerMTok = rate("input"), outputCostPerMTok = rate("output"),
                cacheReadCostPerMTok = rate("cache_read"), cacheWriteCostPerMTok = rate("cache_write"),
                inputAudioCostPerMTok = rate("input_audio"), outputAudioCostPerMTok = rate("output_audio"),
            )
        }
        val costs = CostCalculationService(catalog)
        for (case in file.cases()) {
            val usage = case["usage"]!!.jsonObject
            val turn = costs.turnCost(
                AIVendor.of(case.str("vendor")!!), case.str("model")!!,
                TokenUsageBreakdown(
                    inputTokens = usage.int("input_tokens"), outputTokens = usage.int("output_tokens"),
                    cacheReadTokens = usage.int("cache_read_tokens"), tokensWrittenToCache = usage.int("cache_write_tokens"),
                    audioInputTokens = usage.int("audio_input_tokens"), audioOutputTokens = usage.int("audio_output_tokens"),
                ),
                case.int("reasoning_tokens"),
                case["by_model"]!!.jsonArray.map { part ->
                    val p = part.jsonObject
                    ModelUsage(
                        p.str("vendor")!!, p.str("model")!!, p.int("input_tokens") ?: 0, p.int("output_tokens") ?: 0,
                        reasoningTokens = p.int("reasoning_tokens") ?: 0,
                    )
                },
            )
            val expect = case["expect"]!!.jsonObject
            fun close(key: String, actual: Double?) {
                if (key !in expect) return
                val wanted = (expect[key] as? JsonElement)?.takeIf { it !is JsonNull }?.jsonPrimitive?.doubleOrNull
                if (wanted == null) assertNull(actual, "${case.name()}: $key") else assertTrue(actual != null && kotlin.math.abs(actual - wanted) < 1e-9, "${case.name()}: $key $actual != $wanted")
            }
            close("cost_usd", turn.costUsd)
            close("reasoning_cost_usd", turn.reasoningCostUsd)
            expect["shares"]?.jsonArray?.let { shares ->
                assertEquals(shares.size, turn.shares.size, case.name())
                shares.zip(turn.shares).forEach { (want, got) ->
                    val w = want.jsonObject
                    assertEquals(w.str("vendor"), got.vendor.name.lowercase(), case.name())
                    assertEquals(w.str("model"), got.model, case.name())
                    assertEquals(w.int("input_tokens") ?: 0, got.inputTokens, case.name())
                    assertEquals(w.int("output_tokens") ?: 0, got.outputTokens, case.name())
                    val cost = w["cost_usd"]?.jsonPrimitive?.doubleOrNull
                    assertTrue(cost == null && got.costUsd == null || cost != null && got.costUsd != null && kotlin.math.abs(cost - got.costUsd!!) < 1e-9, case.name())
                }
            }
        }
    }

    @Test
    fun `context estimate`() {
        val file = fixture("context_estimate.json")
        for (case in file.cases("of")) {
            val message = message(
                "m", "user", null, chars = case.int("text_chars") ?: 0,
                toolCalls = case.int("tool_calls_chars")?.let { "x".repeat(it) },
                toolResults = case.int("tool_results_chars")?.let { "x".repeat(it) },
                attachments = case["media_types"]?.jsonArray.orEmpty().mapIndexed { i, type -> AttachmentRef("att$i", "k$i", type.jsonPrimitive.content) },
            )
            val current = case["current"]?.jsonPrimitive?.booleanOrNull ?: false
            assertEquals(case.int("expect"), ContextEstimate.of(message, current), case.name())
        }
        for (case in file.cases("budget")) {
            assertEquals(
                case.int("expect"),
                ContextEstimate.budget(case.int("max_input_tokens"), case.int("max_output_tokens")!!, "x".repeat(case.int("system_prompt_chars") ?: 0), case.int("snapshot_cap_tokens")!!, case.int("cap")),
                case.name(),
            )
        }
        for (case in file.cases("measurable")) {
            assertEquals(
                case.int("expect"),
                ContextEstimate.measurable("x".repeat(case.int("text_chars") ?: 0), case.int("tool_results_chars")?.let { "x".repeat(it) }, case.int("images") ?: 0),
                case.name(),
            )
        }
    }

    @Test
    fun `context window`() = runTest {
        val file = fixture("context_window.json")
        val defaults = file["settings"]!!.jsonObject
        for (case in file.cases()) {
            val messages = mutableMapOf<String, Message>()
            val snapshots = mutableMapOf<String, ContextSnapshot>()
            for (branch in case["branches"]?.jsonArray.orEmpty().map { it.jsonObject }) {
                val prefix = branch.str("prefix") ?: ""
                val marked = branch["snapshots"]?.jsonArray.orEmpty().map { it.jsonPrimitive.int }.toSet()
                var previous = branch.str("from")
                for (t in 1..branch.int("count")!!) {
                    messages["${prefix}u$t"] = message("${prefix}u$t", "user", previous)
                    messages["${prefix}a$t"] = message("${prefix}a$t", "assistant", "${prefix}u$t", snapshot = t in marked)
                    if (t in marked) snapshots["${prefix}a$t"] = snapshotAt(t, prefix)
                    previous = "${prefix}a$t"
                }
            }
            for (m in case["messages"]?.jsonArray.orEmpty().map { it.jsonObject }) {
                messages[m.str("id")!!] = message(m.str("id")!!, m.str("role")!!, m.str("previous"), forkedFrom = m.str("forked_from"))
            }
            case["remove_snapshots"]?.jsonArray.orEmpty().forEach { snapshots.remove(it.jsonPrimitive.content) }
            val overrides = case["settings"]?.jsonObject
            val settings = ContextSettings(
                enabled = overrides?.get("enabled")?.jsonPrimitive?.booleanOrNull ?: true,
                turnsPerSnapshot = defaults.int("turns_per_snapshot")!!,
                summarizeAtPercent = defaults.int("summarize_at_percent")!!,
            )
            val builder = ContextWindowBuilder(loadMessage = { messages[it] }, loadSnapshot = { snapshots[it] })
            val window = builder.build(case.str("reply"), message("now", "user", case.str("reply"), chars = 40), settings, case.int("budget"))

            val expect = case["expect"]!!.jsonObject
            val label = case.name()
            if ("pinned_turn" in expect) assertEquals(expect.int("pinned_turn"), window.pinned?.turn, label)
            expect.int("message_count")?.let { assertEquals(it, window.messages.size, label) }
            expect.str("message_ids_first")?.let { assertEquals(it, window.messages.first().messageId, label) }
            expect.str("message_ids_last")?.let { assertEquals(it, window.messages.last().messageId, label) }
            expect.int("last_turn")?.let { assertEquals(it, window.lastTurn, label) }
            expect.int("turns_since_snapshot")?.let { assertEquals(it, window.turnsSinceSnapshot, label) }
            expect["excluded_message_ids"]?.jsonArray?.let { ids -> assertEquals(ids.map { it.jsonPrimitive.content }, window.excludedMessageIds(), label) }
            expect["turn_keys"]?.jsonArray?.let { keys -> assertEquals(keys.map { it.jsonPrimitive.int }.toSet(), window.turnIds().keys, label) }
            expect.str("no_message_prefix")?.let { prefix -> assertTrue(window.messages.none { it.messageId.startsWith(prefix) }, label) }
            if (expect["payload_null"]?.jsonPrimitive?.booleanOrNull == true) assertNull(window.payload("conv-1"), label)
        }
    }

    private fun message(
        id: String, role: String, previous: String?, chars: Int = 400, snapshot: Boolean = false, forkedFrom: String? = null,
        toolCalls: String? = null, toolResults: String? = null, attachments: List<AttachmentRef> = emptyList(),
    ) = Message(
        messageId = id, conversationId = "conv-1", text = "x".repeat(chars), client = "REACT_APP", role = role,
        customerId = "cust-1", systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "m")),
        previousMessageId = previous, contextSnapshot = snapshot, forkedFromMessageId = forkedFrom,
        toolCallsJson = toolCalls, toolResultsJson = toolResults, attachments = attachments,
    )

    private fun snapshotAt(t: Int, prefix: String) = ContextSnapshot(
        conversationId = "conv-1", customerId = "cust-1", replyId = "${prefix}a$t", userMessageId = "${prefix}u$t",
        turn = t, basedOn = null, foldsFromTurn = 1, rebuiltAtTurn = t, foldsSinceRebuild = 0,
        turns = (1..t).associateWith { TurnIds("${prefix}u$it", "${prefix}a$it") }, authors = setOf("cust-1"),
        doc = SnapshotDoc(goal = "goal at $t", timeline = (1..t).map { SnapshotTimelineLine(it, null, "turn $it") }),
        tokensEstimate = 100,
    )

    private fun errorChunk(e: JsonObject) = StreamChunk.Error(
        message = e.str("message")!!, errorType = e.str("error_type"), code = e.str("code"),
        params = e["params"]?.jsonObject?.mapValues { it.value.jsonPrimitive.content }.orEmpty(), detail = e.str("detail"),
    )

    private fun chunk(c: JsonObject): StreamChunk = when (val kind = c.str("kind")) {
        "content" -> StreamChunk.Content(c.str("text")!!)
        "content_reset" -> StreamChunk.ContentReset
        "run_restarted" -> StreamChunk.RunRestarted
        "stop_reason" -> StreamChunk.StopReason(c.str("reason")!!)
        "activity" -> StreamChunk.Activity(c.str("json")!!, liveOnly = c["live_only"]?.jsonPrimitive?.booleanOrNull ?: false)
        "activity_detail" -> StreamChunk.ActivityDetail(c.str("json")!!)
        "tool_calls" -> StreamChunk.ToolCalls(c.str("json")!!)
        "web_sources" -> StreamChunk.WebSources(c.str("json")!!)
        "generated_artifacts" -> StreamChunk.GeneratedArtifacts(c.str("json")!!)
        "awaiting_input" -> StreamChunk.AwaitingInput(c.str("json")!!)
        "error" -> errorChunk(c)
        "usage" -> StreamChunk.Usage(c.int("input_tokens")!!, c.int("output_tokens")!!, c.int("total_tokens")!!, c.int("tokens_read_from_cache") ?: 0)
        "run_started" -> StreamChunk.RunStarted(c.str("run_id")!!, c["from_seq"]!!.jsonPrimitive.long, c["elapsed_ms"]?.jsonPrimitive?.longOrNull)
        "position" -> StreamChunk.Position(c["seq"]!!.jsonPrimitive.long)
        "keep_alive" -> StreamChunk.KeepAlive
        else -> error("unknown chunk kind $kind")
    }
}
