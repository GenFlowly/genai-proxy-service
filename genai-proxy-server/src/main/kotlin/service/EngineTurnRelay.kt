package com.genflowly.service

import com.genflowly.models.AIConfig
import com.genflowly.observability.Metrics
import com.genflowly.observability.metricVendor
import com.genflowly.providers.EngineIdentity
import com.genflowly.providers.EngineTurnsClient
import com.genflowly.providers.RunsClient
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

private val logger = KotlinLogging.logger {}

/**
 * The engine path of a turn (UA-583, UA-584): the proxy has authenticated the
 * caller and applied the consent gate; the engine's turn route (`/turns` on
 * the retrieval server) does the rest and answers with the same NDJSON frames
 * and X-* headers the Kotlin path sends, having written the same rows. This
 * relay forwards the web app's body as it came, passes the frames through and
 * keeps what cancel and reattach need. A turn the engine doesn't take (its
 * route refuses, is down, or is older than this one) falls back to the Kotlin
 * path, so the switch never costs a reply. Whether the engine took it says the
 * row of its run ([com.genflowly.providers.EngineRunRecord]), so none is run twice.
 */
class EngineTurnRelay(
    private val turns: EngineTurnsClient,
    private val runsClient: RunsClient,
) {
    /** A turn the engine took: the ids for the client's headers, and the frames. */
    data class Started(
        val conversationId: String,
        val messageId: String,
        val responseMessageId: String,
        val runId: String,
        val instructionId: String?,
        val instructionVersion: String?,
        val frames: Flow<String>,
        private val relayed: Relayed,
    ) {
        val replyStored: Boolean get() = relayed.replyStored
    }

    /** [body]'s frames as they come, and what the closing `done` said of them. */
    class Relayed(body: Flow<String>) {
        @Volatile var status: String? = null
            private set

        /** Whether the [frames] ended with word that the reply is stored. One that ended in an error, or broke off, may be stored later. */
        val replyStored: Boolean get() = status == "ok" || status == "cancelled"

        val frames: Flow<String> = flow {
            var tail = ""
            body.collect { chunk ->
                tail = (tail + chunk).takeLast(TAIL_CHARS)
                emit(chunk)
            }
            status = doneStatus(tail)
        }
    }

    /** response message id or client generation id -> (customer, run) */
    private val active = ConcurrentHashMap<String, Pair<String, String>>()

    /** Null when the engine didn't take the turn: the caller runs the Kotlin path. Throws when it did and its stream can't be had ([EngineTurnsClient.streamTurn]). */
    suspend fun start(identity: EngineIdentity, requestJson: String, config: AIConfig, generationId: String?, runId: String? = null): Started? {
        val opened = turns.streamTurn(identity, requestJson, runId) ?: return fallback(identity)
        fun header(name: String) = opened.headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
        val responseMessageId = header(RESPONSE_MESSAGE_ID).orEmpty()
        val startedRunId = header(RUN_ID)
        val ids = listOfNotNull(responseMessageId.takeIf { it.isNotBlank() }, generationId?.takeIf { it.isNotBlank() })
        if (startedRunId != null) ids.forEach { active[it] = identity.customerId to startedRunId }
        val relayed = Relayed(opened.body)
        return Started(
            conversationId = header(CONVERSATION_ID).orEmpty(),
            messageId = header(MESSAGE_ID).orEmpty(),
            responseMessageId = responseMessageId,
            runId = startedRunId.orEmpty(),
            instructionId = header(INSTRUCTION_ID),
            instructionVersion = header(INSTRUCTION_VERSION),
            frames = counted(relayed, config) { ids.forEach(active::remove) },
            relayed = relayed,
        )
    }

    /** The non-streaming turn's response body, or null when the engine didn't take it. Throws when it did and its answer is lost ([EngineTurnsClient.completeTurn]). */
    suspend fun complete(identity: EngineIdentity, requestJson: String, runId: String? = null): String? =
        turns.completeTurn(identity, requestJson, runId) ?: run { fallback(identity); null }

    /** Stops an engine-path turn the caller started; false when [id] names none. */
    suspend fun cancel(customerId: String, id: String): Boolean {
        val (owner, runId) = active[id] ?: return false
        if (owner != customerId) return false
        return runsClient.cancelRun(owner, runId)
    }

    /** The run's frames from [fromSeq] for its owner, or null when the engine has none. */
    suspend fun reattach(identity: EngineIdentity, runId: String, fromSeq: Long): Relayed? =
        turns.reattach(identity, runId, fromSeq)?.let { Relayed(it.body) }

    private fun fallback(identity: EngineIdentity): Started? {
        Metrics.count("generation_path_fallback_total", 1.0, "path" to GenerationPath.ENGINE.label)
        logger.warn { "Engine path: the engine didn't take the turn of ${identity.customerId}; the Kotlin path does" }
        return null
    }

    /** The frames of [relayed]; their closing `done` status counts in generation_total under path engine. */
    private fun counted(relayed: Relayed, config: AIConfig, finished: () -> Unit): Flow<String> = flow {
        var status = RELAY_CLOSED
        try {
            relayed.frames.collect { emit(it) }
            status = relayed.status ?: "error"
        } finally {
            finished()
            Metrics.count(
                "generation_total", 1.0,
                "status" to status,
                "vendor" to config.aiVendor.metricVendor(),
                "model" to config.model,
                "path" to GenerationPath.ENGINE.label,
            )
        }
    }

    companion object {
        const val CONVERSATION_ID = "X-Conversation-Id"
        const val MESSAGE_ID = "X-Message-Id"
        const val RESPONSE_MESSAGE_ID = "X-Response-Message-Id"
        const val INSTRUCTION_ID = "X-Instruction-Id"
        const val INSTRUCTION_VERSION = "X-Instruction-Version"
        /** The engine's run id, for cancel; the proxy doesn't pass it on. */
        const val RUN_ID = "X-Engine-Run-Id"
        /** generation_total status: the client left an engine-path stream before its end; the run goes on. */
        const val RELAY_CLOSED = "relay_closed"
        private const val TAIL_CHARS = 4096

        /** The status of the stream's closing `done` frame, or null when it ended without one. */
        fun doneStatus(tail: String): String? = tail.trimEnd().substringAfterLast('\n').trim().let { last ->
            val frame = runCatching { Json.parseToJsonElement(last) as? JsonObject }.getOrNull() ?: return null
            if (frame["t"]?.jsonPrimitive?.contentOrNull != "done") null else frame["status"]?.jsonPrimitive?.contentOrNull
        }
    }
}

/**
 * Ids of the runs the engine path starts, `eng_<customerId>_<hex>`, given by
 * the proxy with the turn: the owner is in the id, so reattach and resume can
 * check the caller without a conversation (as [TestRuns]), and so does the
 * engine for every question about the run.
 */
object EngineRuns {
    private const val PREFIX = "eng_"

    fun newRunId(customerId: String): String = runId(customerId, UUID.randomUUID().toString().replace("-", ""))

    fun runId(customerId: String, hex: String): String = "$PREFIX${customerId}_$hex"

    fun isEngineRun(runId: String): Boolean = runId.startsWith(PREFIX)

    fun belongsTo(runId: String, customerId: String): Boolean =
        customerId.isNotBlank() && runId.startsWith("$PREFIX${customerId}_")
}
