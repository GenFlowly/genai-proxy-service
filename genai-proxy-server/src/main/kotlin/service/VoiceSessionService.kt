package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.utils.HeapWeight
import com.genflowly.messages.params
import com.genflowly.messages.VoiceMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.requireInput
import com.genflowly.models.AIVendor
import com.genflowly.providers.RetrievalServerClient
import io.ktor.client.plugins.websocket.DefaultClientWebSocketSession
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import com.genflowly.models.AIConfig
import com.genflowly.models.Message
import com.genflowly.models.TokenBuckets
import com.genflowly.models.retrieval.usageExtras
import com.genflowly.models.toProviderString
import com.genflowly.utils.redactedForLog
import org.slf4j.LoggerFactory

private data class VoiceTurnUsage(
    val inputTokens: Int = 0,
    val outputTokens: Int = 0,
    val totalTokens: Int = 0,
    val cacheReadTokens: Int = 0,
    val inputTextTokens: Int = 0,
    val inputAudioTokens: Int = 0,
    val cachedTextTokens: Int = 0,
    val cachedAudioTokens: Int = 0,
    val outputTextTokens: Int = 0,
    val outputAudioTokens: Int = 0,
    val reasoningTokens: Int = 0,
    /** Every other count the vendor reported, by its own name (see TokenBuckets). */
    val extraTokens: Map<String, Long> = emptyMap()
) {
    /** A turn can produce several usage events (e.g. a tool-call round plus the final response) — sum them. */
    operator fun plus(other: VoiceTurnUsage) = VoiceTurnUsage(
        inputTokens + other.inputTokens,
        outputTokens + other.outputTokens,
        totalTokens + other.totalTokens,
        cacheReadTokens + other.cacheReadTokens,
        inputTextTokens + other.inputTextTokens,
        inputAudioTokens + other.inputAudioTokens,
        cachedTextTokens + other.cachedTextTokens,
        cachedAudioTokens + other.cachedAudioTokens,
        outputTextTokens + other.outputTextTokens,
        outputAudioTokens + other.outputAudioTokens,
        reasoningTokens + other.reasoningTokens,
        TokenBuckets.plus(extraTokens, other.extraTokens)
    )

    fun toBreakdown() = TokenUsageBreakdown(
        inputTokens = inputTokens,
        outputTokens = outputTokens,
        cacheReadTokens = cacheReadTokens,
        inputTextTokens = inputTextTokens,
        inputAudioTokens = inputAudioTokens,
        cachedTextTokens = cachedTextTokens,
        cachedAudioTokens = cachedAudioTokens,
        outputTextTokens = outputTextTokens,
        outputAudioTokens = outputAudioTokens
    )
}

/**
 * Business logic behind the realtime voice WebSocket: session.init handshake
 * validation, credential/instruction/conversation resolution, upstream init
 * payload construction, and per-turn transcript + usage persistence. The
 * activity keeps only the WebSocket transport (frame relay and lifecycle).
 */
class VoiceSessionService(
    private val conversationService: ConversationService,
    private val instructionService: InstructionService,
    private val customerCredentialsService: CustomerCredentialsService,
    private val retrievalServerClient: RetrievalServerClient,
    private val costCalculationService: CostCalculationService,
    private val json: Json,
    private val graphRepository: com.genflowly.repository.GraphRepository,
    /** The agent's space: a voice turn follows the same space rules as a typed one. */
    private val agentSpaces: AgentSpaces = AgentSpaces(graphRepository),
    /** Whether, and to where, a call's tool calls may be POSTed (VOICE_WEBHOOKS_ENABLED, VOICE_WEBHOOK_PORTS). */
    private val webhooks: VoiceWebhookPolicy = VoiceWebhookPolicy.fromEnv(),
    /** What the threads of running generations and voice sessions may take of this instance. */
    private val reads: ConversationReads = ConversationReads(),
    /** The models' context windows; without it a session opens with as much of the thread as the server may hold. */
    private val modelCatalog: ModelCatalogService? = null,
) {
    private val logger = LoggerFactory.getLogger("VoiceSessionService")

    /** Opens the upstream retrieval-server voice WebSocket for [customerId] and runs [handler] on it. */
    suspend fun connectUpstream(customerId: String, handler: suspend DefaultClientWebSocketSession.() -> Unit) =
        retrievalServerClient.voiceSession(customerId, handler)

    /**
     * Attaches genflowly's server-side control channel to a live WebRTC call
     * using the customer's stored OPENAI key, which the retrieval server
     * reads (UA-508). The browser keeps the audio leg; this channel carries
     * session.update, steering injections, tool relay and usage metering.
     */
    suspend fun attachCallControl(
        customerId: String,
        request: com.genflowly.models.api.AttachVoiceCallRequest
    ): kotlinx.serialization.json.JsonObject {
        webhooks.requireAllowed(request.webhookUrl, request.webhookSecret)
        if (!customerCredentialsService.hasCustomerApiKey(AIVendor.OPENAI, customerId)) {
            return kotlinx.serialization.json.buildJsonObject {
                put("attached", kotlinx.serialization.json.JsonPrimitive(false))
                put(
                    "error",
                    kotlinx.serialization.json.JsonPrimitive(
                        "No OpenAI API key stored for this account — store one before attaching call control."
                    )
                )
            }
        }
        return retrievalServerClient.attachVoiceCall(
            callId = request.callId,
            customerId = customerId,
            sessionUpdate = request.sessionUpdate,
            webhookUrl = request.webhookUrl,
            webhookSecret = request.webhookSecret,
        )
    }

    suspend fun sendCallEvents(
        customerId: String,
        request: com.genflowly.models.api.SendVoiceCallEventsRequest
    ): kotlinx.serialization.json.JsonObject =
        retrievalServerClient.sendVoiceCallEvents(request.callId, customerId, request.events)

    suspend fun callStatus(customerId: String, callId: String): kotlinx.serialization.json.JsonObject =
        retrievalServerClient.voiceCallStatus(callId, customerId)

    suspend fun detachCall(customerId: String, callId: String): kotlinx.serialization.json.JsonObject =
        retrievalServerClient.detachVoiceCall(callId, customerId)

    /**
     * Mints an OpenAI Realtime ephemeral client secret with the customer's
     * stored OPENAI key, for browser WebRTC voice clients that connect to
     * OpenAI directly instead of through the genflowly voice WebSocket. The
     * long-lived vendor key never leaves the backend; the caller gets only the
     * short-lived secret.
     */
    suspend fun createClientSecret(
        customerId: String,
        request: com.genflowly.models.api.CreateVoiceClientSecretRequest
    ): com.genflowly.providers.RealtimeClientSecretResult {
        if (!customerCredentialsService.hasCustomerApiKey(AIVendor.OPENAI, customerId)) {
            return com.genflowly.providers.RealtimeClientSecretResult(
                error = VoiceMessage.VOICE_NO_OPENAI_KEY.english,
                missingKey = true,
            )
        }
        return retrievalServerClient.createRealtimeClientSecret(
            customerId = customerId,
            model = request.model,
            instructions = request.instructions,
            voice = request.voice,
            inputTranscriptionModel = request.inputTranscriptionModel,
        )
    }

    sealed class SessionInitResult {
        /** Handshake invalid — send the message to the client and close. */
        data class Rejected(
            val message: ServerMessage,
            val params: Map<String, String> = emptyMap(),
            val detail: String? = null,
        ) : SessionInitResult()
        data class Ready(val session: VoiceSession) : SessionInitResult()
    }

    /**
     * Validates the session.init frame and resolves everything a voice session
     * needs: vendor + model, API key, system prompt, conversation (created or
     * write-access-checked) and prior message history.
     */
    suspend fun initSession(customerId: String, initText: String): SessionInitResult {
        val init = try {
            json.parseToJsonElement(initText).jsonObject
        } catch (e: Exception) {
            return SessionInitResult.Rejected(VoiceMessage.VOICE_INIT_NOT_JSON)
        }
        if (init["type"]?.jsonPrimitive?.content != "session.init") {
            return SessionInitResult.Rejected(VoiceMessage.VOICE_INIT_NOT_FIRST)
        }

        // --- Resolve vendor + model from aiConfig (same shape as generate-text) ---
        val aiConfigJson = init["aiConfig"]?.jsonObject
            ?: return SessionInitResult.Rejected(GeneralMessage.MISSING_PARAMETER, params("name" to "aiConfig"))
        val vendorName = aiConfigJson["aiVendor"]?.jsonPrimitive?.content
        val vendor = when (vendorName) {
            "OPENAI" -> AIVendor.OPENAI
            "GEMINI" -> AIVendor.GEMINI
            else -> null
        } ?: return SessionInitResult.Rejected(VoiceMessage.VOICE_VENDOR_UNSUPPORTED, params("vendor" to vendorName))
        val model = aiConfigJson["model"]?.jsonPrimitive?.content
            ?: return SessionInitResult.Rejected(GeneralMessage.MISSING_PARAMETER, params("name" to "aiConfig.model"))
        val maxTokens = aiConfigJson["maxTokens"]?.jsonPrimitive?.content?.toIntOrNull()
        val client = init["client"]?.jsonPrimitive?.content ?: "voice"
        val agentic = init["agentic"]?.jsonPrimitive?.content?.toBooleanStrictOrNull() ?: true

        // Optional explicit agent (graph) for the knowledge tool — null keeps
        // the server-side default resolution, same contract as generate-text.
        val agentId = init["agentId"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() }
        val graphItem = agentId?.let { graphRepository.getCustomerGraph(it) }
        if (agentId != null) {
            val owner = graphItem?.get("customerId")?.s()
            val accessible = graphItem != null && graphItem["deletedAt"] == null &&
                (owner == customerId || owner == com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER)
            if (!accessible) return SessionInitResult.Rejected(VoiceMessage.VOICE_AGENT_NOT_FOUND, params("agentId" to agentId))
        }

        if (!customerCredentialsService.hasCustomerApiKey(vendor, customerId)) {
            return SessionInitResult.Rejected(VoiceMessage.VOICE_NO_API_KEY, params("vendor" to vendorName))
        }

        // --- Resolve instruction (persona) into the system prompt ---
        val promptJson = init["prompt"]?.jsonObject
        val instructionId = promptJson?.get("instructionId")?.jsonPrimitive?.content ?: ""
        val instructionVersion = promptJson?.get("instructionVersion")?.jsonPrimitive?.content ?: ""
        listOf("aiConfig.model" to model, "prompt.instructionId" to instructionId, "prompt.instructionVersion" to instructionVersion)
            .firstOrNull { (_, value) -> value.length > MAX_TURN_FIELD_CHARS }
            ?.let { (field, _) ->
                return SessionInitResult.Rejected(GenerationMessage.GENERATION_FIELD_TOO_LONG, params("field" to field, "max" to MAX_TURN_FIELD_CHARS))
            }
        val systemPrompt = if (instructionId.isNotBlank()) {
            instructionService.getInstructionVersion(
                customerId, instructionId, instructionVersion.toIntOrNull() ?: 1
            )?.instruction ?: ""
        } else ""

        // --- Resolve or create the conversation (enforces write access and the agent's space) ---
        val requestedConversationId = init["conversationId"]?.jsonPrimitive?.content
        val requestedProjectId = init["projectId"]?.jsonPrimitive?.content
        val conversationId = try {
            conversationService.resolveWritableConversationId(
                customerId, client, requestedConversationId, requestedProjectId, space = agentSpaces.spaceOf(graphItem)
            )
        } catch (e: InvalidInputException) {
            // The agent or the project is in the other space: the client shows that message itself.
            return SessionInitResult.Rejected(e.serverMessage, e.params)
        } catch (e: Exception) {
            // A refusal the server worded (no write access) is shown; any other failure's text stays in the log.
            if (e !is HasServerMessage) logger.error("Voice session: conversation could not be resolved", e.redactedForLog())
            val refusal = (e as? HasServerMessage)?.let { it.serverMessage.text(it.params) }
            return SessionInitResult.Rejected(VoiceMessage.VOICE_CONVERSATION_UNUSABLE, detail = refusal)
        }

        if (instructionId.isNotBlank()) {
            instructionService.trackInstructionUsage(customerId, conversationId, instructionId)
        }

        // --- Load prior messages as context for the voice model ---
        val lastMessageId: String? = conversationService.getLatestMessageId(conversationId, customerId)
        val window = windowOf(vendor, model)
        val threadRoom = ThreadRoom(
            ContextEstimate.budget(window, maxTokens ?: 0, systemPrompt, snapshotCapTokens = 0), ContextEstimate.largest(window, systemPrompt),
        )
        val (thread, threadHold) = try {
            reads.readThread(customerId, HeapWeight::ofThread) {
                reads.gather(customerId, most = reads.largestThread, tooLarge = ConversationRefusedException::tooLarge) { gathering ->
                    conversationService.getThread(conversationId, lastMessageId, current = null, threadRoom) {
                        gathering.takeIfRoom(HeapWeight.ofThread(listOf(it)))
                    }.texts()
                }
            }
        } catch (e: ConversationRefusedException) {
            return SessionInitResult.Rejected(e.serverMessage, e.params)
        }

        val aiConfig = AIConfig(aiVendor = vendor, model = model, maxTokens = maxTokens)

        val upstreamInit = buildJsonObject {
            put("type", "session.init")
            put("provider", vendor.toProviderString())
            put("model", model)
            init["voice"]?.let { put("voice", it) }
            init["graphModel"]?.let { put("graph_model", it) }
            if (systemPrompt.isNotBlank()) put("system_prompt", systemPrompt)
            put("agentic", agentic)
            agentId?.let { put("graph_id", it) }
            put("customer_id", customerId)
            put("client", client)
            maxTokens?.let { put("llm_max_tokens", it) }
            // No key: the retrieval server reads the customer's key by customer_id (UA-508).
            put("conversation_history", buildJsonArray {
                thread.forEach { msg ->
                    add(buildJsonObject {
                        put("role", msg.role)
                        put("content", msg.text)
                    })
                }
            })
        }

        logger.info(
            "Voice conversation starting: customer={}, vendor={}, model={}, conversation={}, historyTurns={}",
            customerId, vendorName, model, conversationId, thread.size
        )

        return SessionInitResult.Ready(
            VoiceSession(
                conversationId = conversationId,
                upstreamInit = upstreamInit,
                customerId = customerId,
                client = client,
                systemPrompt = systemPrompt,
                instructionId = instructionId,
                instructionVersion = instructionVersion,
                aiConfig = aiConfig,
                lastMessageId = lastMessageId,
                threadHold = threadHold
            )
        )
    }

    /** How many tokens [model] reads at most; null when the catalog doesn't say. */
    private suspend fun windowOf(vendor: AIVendor, model: String): Int? = try {
        modelCatalog?.getCatalogEntry(vendor, model)?.maxInputTokens
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: Exception) {
        null
    }

    /**
     * Per-connection session state: the upstream init payload plus transcript
     * persistence that chains messages onto the conversation as they arrive.
     */
    inner class VoiceSession(
        val conversationId: String,
        val upstreamInit: JsonObject,
        private val customerId: String,
        private val client: String,
        private val systemPrompt: String,
        private val instructionId: String,
        private val instructionVersion: String,
        private val aiConfig: AIConfig,
        private var lastMessageId: String?,
        /** The share of the threads' budget [upstreamInit] takes, until the session ends. */
        val threadHold: AutoCloseable = AutoCloseable {}
    ) {
        // Accumulated usage for the turn in progress; adapters emit usage just
        // before the assistant transcript.done, so it lands on the assistant
        // message exactly like the text-generation flow. Summed (not replaced)
        // because a tool-call turn produces one usage event per model round.
        private var capturedUsage: VoiceTurnUsage? = null

        /**
         * Inspects an upstream event frame: captures usage events and persists
         * finished transcripts as conversation messages. Non-JSON or unrelated
         * frames are ignored — the caller relays every frame regardless.
         */
        suspend fun handleUpstreamEvent(frameText: String) {
            try {
                val event = json.parseToJsonElement(frameText).jsonObject
                when (event["type"]?.jsonPrimitive?.content) {
                    "usage" -> {
                        val usage = event["usage"]?.jsonObject
                        fun field(obj: JsonObject?, key: String) =
                            obj?.get(key)?.jsonPrimitive?.content?.toIntOrNull() ?: 0
                        val details = usage?.get("details")?.jsonObject
                        val turn = VoiceTurnUsage(
                            inputTokens = field(usage, "input_tokens"),
                            outputTokens = field(usage, "output_tokens"),
                            totalTokens = field(usage, "total_tokens"),
                            cacheReadTokens = field(usage, "cache_read_tokens"),
                            inputTextTokens = field(details, "input_text_tokens"),
                            inputAudioTokens = field(details, "input_audio_tokens"),
                            cachedTextTokens = field(details, "cached_text_tokens"),
                            cachedAudioTokens = field(details, "cached_audio_tokens"),
                            outputTextTokens = field(details, "output_text_tokens"),
                            outputAudioTokens = field(details, "output_audio_tokens"),
                            reasoningTokens = field(usage, "reasoning_tokens"),
                            extraTokens = usageExtras(usage)
                        )
                        capturedUsage = capturedUsage?.plus(turn) ?: turn
                    }
                    "transcript.done" -> persistTranscript(
                        role = event["role"]?.jsonPrimitive?.content ?: "user",
                        text = event["text"]?.jsonPrimitive?.content ?: ""
                    )
                }
            } catch (_: Exception) {
                // Non-JSON or unexpected frame — just relay it
            }
        }

        private suspend fun persistTranscript(role: String, text: String) {
            if (text.isBlank()) return
            val usage = if (role == "assistant") capturedUsage else null
            val costUsd = usage?.let {
                costCalculationService.computeCostUsd(aiConfig.aiVendor, aiConfig.model, it.toBreakdown())
            }
            val message = Message(
                conversationId = conversationId,
                customerId = customerId,
                client = client,
                role = role,
                text = text,
                previousMessageId = lastMessageId,
                aiConfig = listOf(aiConfig),
                systemPrompt = systemPrompt,
                instructionId = instructionId.takeIf { it.isNotBlank() },
                instructionVersion = instructionVersion.takeIf { it.isNotBlank() },
                inputTokens = usage?.inputTokens,
                outputTokens = usage?.outputTokens,
                totalTokens = usage?.totalTokens,
                tokensReadFromCache = usage?.cacheReadTokens,
                reasoningTokens = usage?.reasoningTokens?.takeIf { it > 0 },
                audioInputTokens = usage?.inputAudioTokens?.takeIf { it > 0 },
                audioOutputTokens = usage?.outputAudioTokens?.takeIf { it > 0 },
                extraTokens = usage?.extraTokens.orEmpty(),
                costUsd = costUsd
            )
            if (role == "assistant") capturedUsage = null
            try {
                conversationService.addMessageInConversation(message)
                lastMessageId = message.messageId
                logger.info(
                    "Persisted voice {} transcript {} in conversation {}",
                    role, message.messageId, conversationId
                )
            } catch (e: Exception) {
                if (e is ConversationRefusedException && e.isDeleted) logger.info("Kept no voice {} transcript: conversation {} was deleted", role, conversationId)
                else logger.error("Failed to persist voice transcript in conversation $conversationId", e)
            }
        }
    }
}

/**
 * A voice call's webhook: the engine POSTs the model's tool calls to it from inside the platform's
 * network, so a client may name one only when [enabled] (VOICE_WEBHOOKS_ENABLED, off unless
 * "true"), and only an https URL on a public DNS name that resolves to public addresses only
 * (PublicUrls), on port 443 or one of [extraPorts] (VOICE_WEBHOOK_PORTS). The secret is echoed as
 * a header, so it is short and printable.
 */
class VoiceWebhookPolicy(
    private val enabled: Boolean,
    private val extraPorts: Set<Int> = emptySet(),
    private val resolver: com.genflowly.utils.HostResolver = com.genflowly.utils.HostResolver.SYSTEM,
) {
    /** Throws InvalidInputException (VOICE_WEBHOOK_DISABLED, VOICE_WEBHOOK_URL_REFUSED, VOICE_WEBHOOK_SECRET_INVALID). */
    fun requireAllowed(url: String?, secret: String?) {
        if (url == null && secret == null) return
        requireInput(enabled, VoiceMessage.VOICE_WEBHOOK_DISABLED)
        requireInput(url != null, GeneralMessage.MISSING_PARAMETER, "name" to "webhookUrl")
        val refusal = com.genflowly.utils.PublicUrls.check(checkNotNull(url), setOf(443) + extraPorts, resolver, requireResolvable = true)
        requireInput(refusal == null, VoiceMessage.VOICE_WEBHOOK_URL_REFUSED, "reason" to refusal?.code)
        requireInput(
            secret == null || (secret.length in 1..MAX_SECRET_LENGTH && secret.all { it in '!'..'~' }),
            VoiceMessage.VOICE_WEBHOOK_SECRET_INVALID, "max" to MAX_SECRET_LENGTH,
        )
    }

    companion object {
        const val MAX_SECRET_LENGTH = 256

        fun fromEnv(env: (String) -> String? = System::getenv) = VoiceWebhookPolicy(
            enabled = env("VOICE_WEBHOOKS_ENABLED")?.trim().equals("true", ignoreCase = true),
            extraPorts = env("VOICE_WEBHOOK_PORTS")?.split(",")?.mapNotNull { it.trim().toIntOrNull()?.takeIf { port -> port in 1..65535 } }?.toSet().orEmpty(),
        )
    }
}
