package service

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.retrieval.NdjsonFramer
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.observability.Metrics
import com.genflowly.providers.RunsClient
import com.genflowly.service.EngineRuns
import com.genflowly.service.EngineTurn
import com.genflowly.service.EngineTurnRelay
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * UA-583: the engine path's stand-in relays retrieval's /runs as the same
 * frames the Kotlin path sends, under run ids that name their owner, and
 * hands the turn back to the Kotlin path when the run doesn't start.
 */
class EngineTurnRelayTest {

    private val runs = mockk<RunsClient>()
    private val relay = EngineTurnRelay(runs) { 1234 }
    private val turn = EngineTurn(
        customerId = "CU-1", client = "REACT_APP", aiConfig = AIConfig(AIVendor.OPENAI, "gpt-5.4-nano"),
        prompt = "hi", conversationId = "CONV-1", generationId = "GEN-1",
    )
    private var startedRunId: String? = null

    private val events = listOf(
        StreamChunk.RunStarted("run", 0, null),
        StreamChunk.Position(1),
        StreamChunk.Activity("""{"v":2,"type":"turn.start","at":0}"""),
        StreamChunk.Position(2),
        StreamChunk.Content("Hello"),
        StreamChunk.Usage(inputTokens = 3, outputTokens = 1, totalTokens = 4, tokensReadFromCache = 0),
        StreamChunk.StopReason("stop"),
    )

    private fun startsRun(id: String? = "accepted") {
        coEvery {
            runs.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = any(), thinkingLevel = any(), runId = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = any(), graphSnapshot = any(),
                runnerId = any(), codingPreference = any(), platformKeyId = any(), contextWindow = any(),
            )
        } answers { id?.let { arg<String?>(19).also { startedRunId = it } } }
        every { runs.streamRun(any(), any()) } returns flowOf(*events.toTypedArray())
    }

    @Test
    fun `the frames are the Kotlin path's frames, closed by done`() = runTest {
        startsRun()
        val started = assertNotNull(relay.start(turn))

        val framer = NdjsonFramer()
        val expected = events.mapNotNull(framer::frame) + framer.done("ok")
        assertEquals(expected, started.frames.toList())
    }

    @Test
    fun `its run id names the owner and the ids it answers are stable for the run`() = runTest {
        startsRun()
        val started = assertNotNull(relay.start(turn))

        assertEquals(startedRunId, started.runId)
        assertTrue(EngineRuns.isEngineRun(started.runId))
        assertTrue(EngineRuns.belongsTo(started.runId, "CU-1"))
        assertFalse(EngineRuns.belongsTo(started.runId, "CU-2"))
        assertEquals("CONV-1", started.conversationId)
        coVerify {
            runs.startRun(
                customerId = "CU-1", client = "REACT_APP", query = "hi", llmProvider = "openai", llmModel = "gpt-5.4-nano",
                llmMaxTokens = 1234, conversationHistory = any(), systemPrompt = any(), agentic = true,
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = false, requestSource = any(),
                graphId = any(), thinkingLevel = any(), runId = started.runId, memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = false, graphSnapshot = any(),
                runnerId = any(), codingPreference = any(), platformKeyId = null, contextWindow = any(),
            )
        }
    }

    @Test
    fun `a run that doesn't start hands the turn back`() = runTest {
        startsRun(id = null)
        assertNull(relay.start(turn))
    }

    @Test
    fun `only the owner can stop it, by response id or generation id`() = runTest {
        startsRun()
        coEvery { runs.cancelRun(any()) } returns true
        val started = assertNotNull(relay.start(turn))

        assertFalse(relay.cancel("CU-2", started.responseMessageId))
        assertFalse(relay.cancel("CU-1", "unknown"))
        assertTrue(relay.cancel("CU-1", "GEN-1"))
        coVerify(exactly = 1) { runs.cancelRun(started.runId) }
    }

    @Test
    fun `generation_total counts the turn under path engine`() = runTest {
        val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)
        Metrics.init(registry, service = "test-svc")
        startsRun()
        assertNotNull(relay.start(turn)).frames.toList()

        val line = registry.scrape().lines().first { it.startsWith("generation_total{") }
        assertContains(line, "path=\"engine\"")
        assertContains(line, "status=\"ok\"")
    }

    @Test
    fun `a stopped run's done says cancelled`() = runTest {
        startsRun()
        coEvery { runs.cancelRun(any()) } returns true
        val started = assertNotNull(relay.start(turn))
        relay.cancel("CU-1", started.responseMessageId)

        assertContains(started.frames.toList().last(), "\"status\":\"cancelled\"")
    }

    @Test
    fun `the non-streaming answer is the text, the usage and the tool calls`() = runTest {
        startsRun()
        val answer = assertNotNull(relay.complete(turn))
        assertEquals("Hello", answer.text)
        assertEquals(4, answer.usage?.totalTokens)
        assertNull(answer.error)
    }
}
