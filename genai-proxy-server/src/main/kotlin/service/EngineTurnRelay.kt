package com.genflowly.service

import com.genflowly.messages.TurnMessage
import com.genflowly.models.AIConfig
import com.genflowly.models.AttachmentRef
import com.genflowly.models.ToolDefinition
import com.genflowly.models.ToolResult
import com.genflowly.models.retrieval.NdjsonFramer
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.models.retrieval.toFileRefs
import com.genflowly.models.retrieval.toImageRefs
import com.genflowly.models.retrieval.toPayloadToolResults
import com.genflowly.models.retrieval.toPayloadTools
import com.genflowly.models.toProviderString
import com.genflowly.observability.Metrics
import com.genflowly.observability.metricVendor
import com.genflowly.providers.RunsClient
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.json.JsonObject
import mu.KotlinLogging
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

private val logger = KotlinLogging.logger {}

/** One turn as the engine path receives it: what the generate routes carry, nothing the Kotlin path derives. */
data class EngineTurn(
    val customerId: String,
    val client: String,
    val aiConfig: AIConfig,
    val prompt: String,
    val conversationId: String?,
    val agentic: Boolean = true,
    val attachments: List<AttachmentRef> = emptyList(),
    val tools: List<ToolDefinition> = emptyList(),
    val toolChoice: String? = null,
    val toolResults: List<ToolResult> = emptyList(),
    val responseSchema: JsonObject? = null,
    val agentId: String? = null,
    val generationId: String? = null,
    val runnerId: String? = null,
)

/**
 * The engine path of a turn (UA-583): the proxy has authenticated the caller
 * and applied the consent gate; the engine does the rest.
 *
 * Until the turn semantics move (UA-582, UA-584..587), the engine's route is
 * retrieval's durable /runs: this relay starts a run with the turn as the
 * client sent it and relays the run's events as the same NDJSON frames the
 * Kotlin path sends (ChatKeyResolver.scrub, NdjsonFramer, a closing `done`).
 * It does none of the Kotlin path's semantics: no conversation, history,
 * persona, memory, context budget, cost or saved reply. So only the test
 * account belongs on it; then the relay forwards to the engine's turn route
 * instead, which answers frames and X-* headers itself.
 *
 * Its runs carry ids from [EngineRuns], so reattach and resume can tell the
 * caller owns one without a conversation's pending runs.
 */
class EngineTurnRelay(
    private val runsClient: RunsClient,
    private val maxTokens: suspend (AIConfig) -> Int,
) {
    /** A turn the engine took: the ids the client gets as headers, and the frames. */
    data class Started(
        val conversationId: String,
        val messageId: String,
        val responseMessageId: String,
        val runId: String,
        val frames: Flow<String>,
    )

    /** response message id or client generation id -> (customer, run) */
    private val active = ConcurrentHashMap<String, Pair<String, String>>()
    private val cancelled = ConcurrentHashMap.newKeySet<String>()

    /** Null when the engine didn't take the turn (its route refused or is down): the caller runs the Kotlin path. */
    suspend fun start(turn: EngineTurn): Started? {
        val runId = runsClient.startRun(
            customerId = turn.customerId,
            client = turn.client,
            query = turn.prompt,
            llmProvider = turn.aiConfig.aiVendor.toProviderString(),
            llmModel = turn.aiConfig.model,
            llmMaxTokens = maxTokens(turn.aiConfig),
            agentic = turn.agentic,
            queryImages = turn.attachments.toImageRefs(),
            queryFiles = turn.attachments.toFileRefs(),
            tools = turn.tools.toPayloadTools(),
            toolChoice = turn.toolChoice,
            toolResults = turn.toolResults.toPayloadToolResults(),
            responseSchema = turn.responseSchema,
            graphId = turn.agentId,
            thinkingLevel = turn.aiConfig.thinkingLevel,
            runId = EngineRuns.newRunId(turn.customerId),
            runnerId = turn.runnerId,
        ) ?: run {
            Metrics.count("generation_path_fallback_total", 1.0, "path" to GenerationPath.ENGINE.label)
            logger.warn { "Engine path: the run didn't start for ${turn.customerId}; the turn takes the Kotlin path" }
            return null
        }
        val responseMessageId = UUID.nameUUIDFromBytes("$runId-response".toByteArray()).toString()
        val ids = listOfNotNull(responseMessageId, turn.generationId?.takeIf { it.isNotBlank() })
        ids.forEach { active[it] = turn.customerId to runId }
        return Started(
            conversationId = turn.conversationId.orEmpty(),
            messageId = UUID.nameUUIDFromBytes("$runId-message".toByteArray()).toString(),
            responseMessageId = responseMessageId,
            runId = runId,
            frames = frames(runId, turn.aiConfig) { ids.forEach(active::remove) },
        )
    }

    /** Stops an engine-path turn the caller started; false when [id] names none. */
    suspend fun cancel(customerId: String, id: String): Boolean {
        val (owner, runId) = active[id] ?: return false
        if (owner != customerId) return false
        cancelled.add(runId)
        return runsClient.cancelRun(runId)
    }

    /** The run's remaining events as frames, for reattach after a dropped connection. */
    fun reattach(runId: String, fromSeq: Long): Flow<String> = flow {
        val framer = NdjsonFramer()
        var status = "ok"
        var error: StreamChunk.Error? = null
        runsClient.streamRun(runId, fromSeq).collect { received ->
            val chunk = ChatKeyResolver.scrub(received)
            if (chunk is StreamChunk.Error) {
                status = "error"
                error = chunk
            }
            framer.frame(chunk)?.let { emit(it) }
        }
        emit(framer.done(status, error))
    }

    /** The turn's whole answer, for the non-streaming route. */
    suspend fun complete(turn: EngineTurn): Answer? {
        val started = start(turn) ?: return null
        val text = StringBuilder()
        var usage: StreamChunk.Usage? = null
        var toolCalls: String? = null
        var error: StreamChunk.Error? = null
        try {
            runsClient.streamRun(started.runId).collect { received ->
                when (val chunk = ChatKeyResolver.scrub(received)) {
                    is StreamChunk.Content -> text.append(chunk.text)
                    is StreamChunk.ContentReset, is StreamChunk.RunRestarted -> text.setLength(0)
                    is StreamChunk.Usage -> usage = chunk
                    is StreamChunk.ToolCalls -> toolCalls = chunk.json
                    is StreamChunk.Error -> error = chunk
                    else -> {}
                }
            }
        } finally {
            listOfNotNull(started.responseMessageId, turn.generationId).forEach(active::remove)
        }
        count(turn.aiConfig, error?.let { it.errorType ?: "error" } ?: "ok")
        return Answer(started.conversationId, started.responseMessageId, text.toString(), usage, toolCalls, error)
    }

    data class Answer(
        val conversationId: String,
        val messageId: String,
        val text: String,
        val usage: StreamChunk.Usage?,
        val toolCallsJson: String?,
        val error: StreamChunk.Error?,
    )

    private fun frames(runId: String, config: AIConfig, finished: () -> Unit): Flow<String> = flow {
        val framer = NdjsonFramer()
        var status = "ok"
        var error: StreamChunk.Error? = null
        try {
            runsClient.streamRun(runId).collect { received ->
                val chunk = ChatKeyResolver.scrub(received)
                if (chunk is StreamChunk.Error) {
                    status = "error"
                    error = chunk.copy(errorType = chunk.errorType ?: "provider_error")
                }
                framer.frame(chunk)?.let { emit(it) }
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            // The client went away; the run goes on in the engine.
            status = RELAY_CLOSED
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Engine path: the run $runId's stream failed" }
            status = "error"
            error = StreamChunk.Error.of(TurnMessage.TURN_FAILED, "exception").also { failure ->
                framer.frame(failure)?.let { emit(it) }
            }
        } finally {
            finished()
            if (cancelled.remove(runId)) status = "cancelled"
            count(config, if (status == "error") error?.errorType ?: "error" else status)
        }
        emit(framer.done(status, error))
    }

    private companion object {
        /** generation_total status: the client left a relayed stream before its end. */
        const val RELAY_CLOSED = "relay_closed"
    }

    private fun count(config: AIConfig, status: String) = Metrics.count(
        "generation_total", 1.0,
        "status" to status,
        "vendor" to config.aiVendor.metricVendor(),
        "model" to config.model,
        "path" to GenerationPath.ENGINE.label,
    )
}

/**
 * Ids of the runs the engine path starts: the owner is in the id, so reattach
 * and resume can check the caller without a conversation (as [TestRuns]).
 */
object EngineRuns {
    private const val PREFIX = "eng_"

    fun newRunId(customerId: String): String = "$PREFIX${customerId}_${UUID.randomUUID().toString().replace("-", "")}"

    fun isEngineRun(runId: String): Boolean = runId.startsWith(PREFIX)

    fun belongsTo(runId: String, customerId: String): Boolean =
        customerId.isNotBlank() && runId.startsWith("$PREFIX${customerId}_")
}
