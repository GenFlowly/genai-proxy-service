package service

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.observability.Metrics
import com.genflowly.providers.EngineIdentity
import com.genflowly.providers.EngineStream
import com.genflowly.providers.EngineTurnsClient
import com.genflowly.providers.RunsClient
import com.genflowly.service.EngineTurnRelay
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.mockk.coEvery
import io.mockk.coVerify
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
 * UA-583/584: the engine path relays the engine's turn route, the frames as
 * they come and the ids from its headers; a turn the engine doesn't take is
 * handed back to the Kotlin path.
 */
class EngineTurnRelayTest {

    private val turns = mockk<EngineTurnsClient>()
    private val runs = mockk<RunsClient>()
    private val relay = EngineTurnRelay(turns, runs)
    private val identity = EngineIdentity("CU-1", "REACT_APP")
    private val config = AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")
    private val frames = listOf("{\"t\":\"run\",\"v\":\"eng_CU-1_x\",\"s\":0}\n", "{\"t\":\"c\",\"v\":\"Hello\",\"s\":1}\n",
        "{\"t\":\"done\",\"status\":\"ok\",\"s\":2}\n")
    private val headers = mapOf(
        "X-Conversation-Id" to "CONV-1", "x-message-id" to "MSG-1", "X-Response-Message-Id" to "RESP-1",
        "X-Engine-Run-Id" to "eng_CU-1_x",
    )

    private fun answers(body: List<String> = frames) {
        coEvery { turns.streamTurn(identity, any()) } returns EngineStream(headers, flowOf(*body.toTypedArray()))
    }

    @Test
    fun `the frames pass through and the ids come from the engine's headers`() = runTest {
        answers()
        val started = assertNotNull(relay.start(identity, "{}", config, "GEN-1"))
        assertEquals(frames, started.frames.toList())
        assertEquals(Triple("CONV-1", "MSG-1", "RESP-1"), Triple(started.conversationId, started.messageId, started.responseMessageId))
        assertEquals("eng_CU-1_x", started.runId)
    }

    @Test
    fun `the reply counts as stored only when the stream's end says so`() = runTest {
        suspend fun stored(vararg end: String): Boolean {
            answers(frames.dropLast(1) + end)
            return assertNotNull(relay.start(identity, "{}", config, null)).also { assertFalse(it.replyStored); it.frames.toList() }.replyStored
        }
        assertTrue(stored("{\"t\":\"done\",\"status\":\"ok\"}\n"))
        assertTrue(stored("{\"t\":\"done\",\"status\":\"cancelled\"}\n"))
        assertFalse(stored("{\"t\":\"done\",\"status\":\"error\",\"c\":\"TURN_REPLY_NOT_SAVED\"}\n"))
        assertFalse(stored())
    }

    @Test
    fun `a turn the engine doesn't take hands back to the Kotlin path`() = runTest {
        coEvery { turns.streamTurn(identity, any()) } returns null
        assertNull(relay.start(identity, "{}", config, null))
    }

    @Test
    fun `only the owner can stop it, by response id or generation id`() = runTest {
        answers()
        coEvery { runs.cancelRun(any(), any()) } returns true
        relay.start(identity, "{}", config, "GEN-1")
        assertFalse(relay.cancel("CU-2", "RESP-1"))
        assertFalse(relay.cancel("CU-1", "unknown"))
        assertTrue(relay.cancel("CU-1", "GEN-1"))
        coVerify(exactly = 1) { runs.cancelRun("CU-1", "eng_CU-1_x") }
    }

    @Test
    fun `generation_total counts the done status under path engine`() = runTest {
        val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)
        Metrics.init(registry, service = "test-svc")
        answers(frames.dropLast(1) + listOf("{\"t\":\"done\",\"status\":\"cancel", "led\",\"s\":2}\n"))
        assertNotNull(relay.start(identity, "{}", config, null)).frames.toList()
        val line = registry.scrape().lines().first { it.startsWith("generation_total{") }
        assertContains(line, "path=\"engine\"")
        assertContains(line, "status=\"cancelled\"")
    }

    @Test
    fun `a stream without its done counts as an error`() {
        assertEquals("ok", EngineTurnRelay.doneStatus("{\"t\":\"c\",\"v\":\"a\"}\n{\"t\":\"done\",\"status\":\"ok\"}\n"))
        assertNull(EngineTurnRelay.doneStatus("{\"t\":\"c\",\"v\":\"a\"}\n"))
    }

    @Test
    fun `the non-streaming answer is the engine's body`() = runTest {
        coEvery { turns.completeTurn(identity, "{}") } returns "{\"results\":[]}"
        assertEquals("{\"results\":[]}", relay.complete(identity, "{}"))
    }
}
