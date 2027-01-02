package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.utils.HeapWeight
import com.genflowly.models.api.CodingInstruction
import com.genflowly.models.api.ResolvedCodingPreference
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import com.genflowly.messages.TurnMessage
import com.genflowly.models.AIVendor
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.InstructionResponse
import com.genflowly.models.Prompt
import com.genflowly.models.ToolDefinition
import com.genflowly.models.ToolResult
import com.genflowly.models.retrieval.STOP_REASON_INTERRUPTED
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.models.retrieval.NdjsonFramer
import com.genflowly.models.retrieval.mergeGeneratedArtifacts
import com.genflowly.models.retrieval.parseGeneratedArtifacts
import com.genflowly.models.retrieval.toFileRefs
import com.genflowly.models.retrieval.toImageRefs
import com.genflowly.models.retrieval.toPayloadToolResults
import com.genflowly.models.retrieval.toPayloadTools
import com.genflowly.models.retrieval.toResultsJson
import com.genflowly.config.AppConfig
import com.genflowly.providers.ContextWindowPayload
import com.genflowly.providers.EngineAnswerLostException
import com.genflowly.providers.MemoryContext
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import com.genflowly.repository.GraphRepository
import com.genflowly.DynamoDBConstants.LATEST_VERSION_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.di.AppScope
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.PaygoMessage
import com.genflowly.messages.errorResponse
import com.genflowly.messages.requireInput
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.launch
import com.genflowly.models.AIConfig
import com.genflowly.models.AttachmentRef
import com.genflowly.models.ContextSettings
import com.genflowly.models.retrieval.ConversationMessage
import com.genflowly.models.Message
import com.genflowly.models.toProviderString
import com.genflowly.observability.Metrics
import com.genflowly.observability.metricVendor
import org.slf4j.LoggerFactory
import com.genflowly.utils.ActivityLog
import com.genflowly.utils.ActivityDetails
import com.genflowly.utils.redactedForLog
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withTimeoutOrNull
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * Orchestrates the primary text-generation flows (batch + streaming): request
 * validation, instruction resolution, conversation lifecycle, message
 * persistence, per-vendor fan-out and delegation to the retrieval-server.
 * Utility generations (titles, personas) live elsewhere — see
 * UtilityGenerationService and its callers.
 */
class GenerationOrchestrator(
    customerCredentialsService: CustomerCredentialsService,
    private val instructionService: InstructionService,
    private val conversationService: ConversationService,
    private val retrievalService: RetrievalServerClient,
    private val requestValidator: GenerationRequestValidator,
    private val modelCatalogService: ModelCatalogService,
    private val memoryService: MemoryService,
    private val costCalculationService: CostCalculationService,
    private val graphRepository: GraphRepository,
    private val appScope: AppScope,
    private val runsClient: RunsClient,
    private val conversationManagementService: ConversationManagementService,
    private val customerEntitlementService: CustomerEntitlementService,
    private val providerStatsService: ProviderStatsService? = null,
    private val usageRollupRepository: com.genflowly.repository.UsageRollupRepository? = null,
    /** The versioning system's store: a test run runs the caller's draft of the agent. */
    private val entityVersions: com.genflowly.repository.EntityVersionRepository? = null,
    private val testRunStore: com.genflowly.repository.AgentTestRunRepository? = null,
    /** Where a saved reply's llm step texts (`step.detail`) are kept for its author. */
    private val activityDetails: com.genflowly.repository.ActivityDetailRepository? = null,
    /** Resolves a Mac app run's coding preference (chat, then project; an agent's for Try it). */
    private val codingPreferences: CodingPreferenceService? = null,
    /** Stops a PAYGO FREE customer at a FREE cap before the run starts. */
    private val paygoCaps: PaygoCapService? = null,
    /** The key each turn runs on: the customer's own, else a platform key for PAYGO customers. */
    private val chatKeys: ChatKeyResolver = ChatKeyResolver(customerCredentialsService),
    /** Which space each turn's agent runs in: a Code agent's conversations are on the Build page. */
    private val agentSpaces: AgentSpaces = AgentSpaces(graphRepository),
    /** Builds each turn's thread within the model's budget behind a pinned snapshot, and folds new turns into snapshots. */
    private val contextSnapshots: ContextSnapshotService? = null,
    /** A test stack's ceiling on every model's thread budget (AppConfig.contextBudgetTokenCap). */
    private val contextBudgetTokenCap: Int? = null,
    /** What the threads of running generations may take of this instance. */
    private val reads: ConversationReads = ConversationReads(),
    /** The pauses before each new try to take a finished run out of its conversation's pending set. */
    private val pendingRunRetryMillis: List<Long> = listOf(10_000L, 60_000L, 300_000L),
) {
    private val logger = LoggerFactory.getLogger("GenerationOrchestrator")

    /** The level a Mac app run's Coding agent steps start from. A failed lookup only means the Mac app asks. */
    private suspend fun codingPreferenceOf(
        customerId: String, conversationId: String, agentId: String?, testRun: Boolean,
    ): ResolvedCodingPreference? {
        val preferences = codingPreferences ?: return null
        return try {
            preferences.resolve(customerId, conversationId, agentId, testRun)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("Coding preference lookup failed for {}; the Mac app will ask", customerId, e)
            ResolvedCodingPreference(null, "none", conversationId = conversationId.ifBlank { null }, agentId = agentId)
        }
    }

    /**
     * In-flight streamed generations, for explicit client cancellation. Each
     * generation is registered under its responseMessageId AND (when the
     * client supplied one) its client-generated generationId, so Stop works
     * even before the response headers deliver the server-side id. Entries
     * remove themselves on completion.
     */
    private data class ActiveGeneration(
        val customerId: String,
        val responseMessageId: String,
        val job: kotlinx.coroutines.Job
    )
    private val activeGenerations = java.util.concurrent.ConcurrentHashMap<String, ActiveGeneration>()
    // responseMessageId -> durable run_id, for runs started on the /runs path. Lets
    // cancelGeneration also stop the background run on the retrieval-server.
    private val activeRunIds = java.util.concurrent.ConcurrentHashMap<String, String>()
    /**
     * Cancels that arrived before their generation job was registered: a Stop
     * in the first instants of a request lands while the orchestrator is still
     * in pre-launch setup (conversation/message persistence), when
     * activeGenerations has no entry yet. The id is parked here and honored at
     * registration time, so Stop is reliable at any moment of a generation's
     * life. Entries expire — an id that never registers (generation already
     * finished, or a bogus id) must not pin memory.
     */
    private data class PreCancel(val customerId: String, val atMillis: Long)
    private val preCancelledGenerations = java.util.concurrent.ConcurrentHashMap<String, PreCancel>()
    private val preCancelTtlMillis = 60_000L

    /**
     * True cancel for a streamed generation: stops the upstream LLM work (the
     * background job survives client disconnects by design, so closing the
     * HTTP stream alone no longer stops it). The partial text streamed so far
     * is persisted. [generationId] is either the server-side responseMessageId
     * or the client-generated generationId sent with the generate request.
     * Returns false when nothing is running under that id for this customer —
     * in that case the id is remembered briefly, so a generation that is still
     * in pre-launch setup self-cancels the moment it registers.
     */
    suspend fun cancelGeneration(customerId: String, generationId: String): Boolean {
        val active = activeGenerations[generationId]
        if (active == null) {
            val now = System.currentTimeMillis()
            preCancelledGenerations[generationId] = PreCancel(customerId, now)
            preCancelledGenerations.entries.removeIf { now - it.value.atMillis > preCancelTtlMillis }
            logger.info("Cancel for unregistered generation {} by {} — parked as pre-cancel", generationId, customerId)
            return false
        }
        if (active.customerId != customerId) return false
        logger.info("Cancelling generation {} for customer {}", generationId, customerId)
        // Read before the cancel: the job's completion handler removes the run
        // id, and on a busy machine it can run before the next line does.
        val durableRunId = activeRunIds[active.responseMessageId]
        active.job.cancel(kotlinx.coroutines.CancellationException("Cancelled by user"))
        // Durable path: stop the background run on the retrieval-server too — the
        // job cancel only stops the proxy's relay, not the durable workflow.
        // Launched, not awaited: the client's Stop must not wait on the
        // retrieval-server (or its retries) for the generation to be stopped here.
        durableRunId?.let { runId ->
            appScope.launch {
                runCatching { runsClient.cancelRun(customerId, runId) }
                    .onFailure { logger.warn("Failed to cancel durable run {}: {}", runId, it.message) }
            }
        }
        return true
    }

    /** Consume a parked pre-cancel for [id], only if it belongs to [customerId]. */
    private fun consumePreCancel(customerId: String, id: String?): Boolean {
        if (id.isNullOrBlank()) return false
        val entry = preCancelledGenerations[id] ?: return false
        if (entry.customerId != customerId) return false
        preCancelledGenerations.remove(id)
        return true
    }

    /** The thread one turn sends, what the retrieval server is told of it, and its share of the threads' budget, which whoever runs the turn closes. */
    private class TurnThread(val history: List<ConversationMessage>, val context: ContextWindowPayload?, val hold: AutoCloseable)

    /**
     * The thread [message] sends to [vendor]'s [model]: whole while it fits
     * the context settings' share of the model's budget, else the latest
     * turns behind a pinned snapshot; without one, the latest turns that fit
     * the model's budget and a customer's share of the threads' budget.
     * Launches the fold of the branch's newest turns when one is due.
     */
    private suspend fun turnThread(
        message: Message,
        vendor: AIVendor,
        model: String,
        maxOutputTokens: Int,
        systemPrompt: String,
        settings: ContextSettings?,
    ): TurnThread {
        val service = contextSnapshots?.takeIf { settings != null && message.conversationId.isNotBlank() }
        val threadRoom = threadRoom(vendor, model, maxOutputTokens, systemPrompt, settings)
        val (sent, hold) = reads.readThread(message.customerId, { (_, _, weight) -> weight }) {
            val window = reads.gather(message.customerId, most = reads.largestThread, tooLarge = ConversationRefusedException::tooLarge) { gathering ->
                gathering.take(HeapWeight.ofThread(listOf(message)))
                val hasRoom: (Message) -> Boolean = { gathering.takeIfRoom(HeapWeight.ofThread(listOf(it))) }
                when {
                    service != null -> service.buildWindow(message.conversationId, message.previousMessageId, message, settings!!, threadRoom, hasRoom)
                    message.previousMessageId.isNullOrBlank() -> ContextWindow(listOf(message))
                    else -> conversationService.getThread(message.conversationId, message.previousMessageId, message, threadRoom, hasRoom)
                }
            }
            service?.onTurnStarted(message.customerId, message.conversationId, message.previousMessageId, window, settings!!)
            window.pinned?.let { pinned ->
                logger.info(
                    "Thread of {} for {}/{}: snapshot of turns 1–{} + {} verbatim message(s)",
                    message.conversationId, vendor, model, pinned.turn, window.messages.size
                )
            }
            Triple(window.history(message.customerId), window.payload(message.conversationId), HeapWeight.ofThread(window.messages))
        }
        return TurnThread(sent.first, sent.second, hold)
    }

    /** How long a thread for [model] may be, by its window in the catalog (null when unknown). */
    private suspend fun threadRoom(
        vendor: AIVendor,
        model: String,
        maxOutputTokens: Int,
        systemPrompt: String,
        settings: ContextSettings?,
    ): ThreadRoom {
        val window = try {
            modelCatalogService.getCatalogEntry(vendor, model)?.maxInputTokens
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
        val snapshotCap = settings?.takeIf { it.enabled }?.let { SnapshotCaps.of(it.snapshotSize).hardCapTokens } ?: 0
        return ThreadRoom(
            ContextEstimate.budget(window, maxOutputTokens, systemPrompt, snapshotCap, contextBudgetTokenCap), ContextEstimate.largest(window, systemPrompt),
        )
    }

    /**
     * Refuses a message that alone is larger than [model]'s budget B: no
     * thread could carry it, and the vendor would only answer with an error.
     */
    private suspend fun requireMessageFits(
        text: String,
        toolResults: List<ToolResult>,
        attachments: List<AttachmentRef>,
        vendor: AIVendor,
        model: String,
        maxOutputTokens: Int,
        systemPrompt: String,
        settings: ContextSettings?,
    ) {
        val budget = threadRoom(vendor, model, maxOutputTokens, systemPrompt, settings).budget ?: return
        val size = ContextEstimate.measurable(
            text, toolResults.toResultsJson(), attachments.count { com.genflowly.models.isImageAttachmentMediaType(it.mediaType) }
        )
        requireInput(size <= budget, GenerationMessage.GENERATION_MESSAGE_TOO_LARGE_FOR_MODEL, "model" to model)
    }

    /**
     * Resolve the instruction to use for a generation request. A blank
     * selection means no persona — plain chat, no system prompt — rather than
     * guessing at a default.
     */
    private suspend fun resolveInstruction(
        customerId: String,
        instructionId: String,
        instructionVersion: String
    ): InstructionResponse? {
        if (instructionId.isBlank()) return null
        return instructionService.getInstructionVersion(customerId, instructionId, instructionVersion.toIntOrNull() ?: 1)
    }

    private fun codingInstructionOf(picked: InstructionResponse?): CodingInstruction? =
        picked?.takeIf { it.instruction.isNotBlank() }?.let { CodingInstruction(it.id, it.name, it.version.toString(), it.instruction) }

    /**
     * The checks every turn passes before any work, for a turn the engine path takes (UA-718),
     * which skips [processTextGenerateRequest] and [processTextGenerateStreamRequest]: the
     * attachments and tool-result images are the caller's own (under `customers/<customerId>/`),
     * within the counts and sizes, and of an accepted kind; the tools fit the vendors; the agent
     * is the caller's or a System one; no field is longer than a message keeps; a PAYGO FREE caller is within the caps; and the conversation
     * takes another turn. Throws what those flows throw, so the routes answer it the same way. False for a turn that has to go through
     * those flows all the same ([ConversationService.mayEngineRunTurn]).
     */
    suspend fun validateCallerInput(
        customerId: String,
        aiConfig: List<AIConfig>,
        attachments: List<AttachmentRef>,
        tools: List<ToolDefinition>,
        toolResults: List<ToolResult>,
        responseSchema: kotlinx.serialization.json.JsonObject?,
        agentId: String?,
        conversationId: String?,
        prompt: Prompt? = null,
        selectedResponseId: String? = null,
        regenerateMessageId: String? = null,
    ): Boolean {
        requireShortFields(aiConfig, prompt?.instructionId, prompt?.instructionVersion, selectedResponseId)
        requestValidator.validateAttachments(attachments, customerId)
        requestValidator.validateTools(tools, toolResults, aiConfig.map { it.aiVendor }, customerId)
        requireInput(responseSchema == null || tools.isEmpty(), GenerationMessage.GENERATION_SCHEMA_WITH_TOOLS)
        validateAgentAccess(agentId, customerId)
        paygoCaps?.requireWithinCaps(customerId)
        if (conversationId.isNullOrBlank()) return true
        return conversationService.mayEngineRunTurn(conversationId, customerId)
    }

    private fun requireShortFields(aiConfig: List<AIConfig>, instructionId: String?, instructionVersion: String?, selectedResponseId: String?) =
        requestValidator.validateLengths(
            aiConfig, "instructionId" to instructionId, "instructionVersion" to instructionVersion, "selectedResponseId" to selectedResponseId,
        )

    /**
     * Validates an explicitly requested agent (graph): it must exist, not be
     * deleted, and be owned by the customer or published by System. Same
     * access rule as GraphService.getAgent. Returns its live row, or null
     * for no agent (server-side default resolution).
     */
    private suspend fun validateAgentAccess(agentId: String?, customerId: String): Map<String, AttributeValue>? {
        if (agentId.isNullOrBlank()) return null
        val item = graphRepository.getCustomerGraph(agentId)
        val owner = item?.get("customerId")?.s()
        requireInput(
            item != null && item["deletedAt"] == null && (owner == customerId || owner == SYSTEM_GRAPH_OWNER),
            GenerationMessage.GENERATION_AGENT_NOT_FOUND,
            "agentId" to agentId
        )
        return item
    }

    /**
     * Counts a chat turn on the agent it runs, on the customer's own usage
     * row: the requested one, else the customer's default, else the System
     * default (the order the retrieval server resolves them in). Launched, so
     * the count never delays the turn. Only agentic turns run an agent.
     */
    private fun recordAgentUse(customerId: String, agentId: String?) {
        appScope.launch {
            runCatching {
                val graphId = agentId?.takeIf { it.isNotBlank() }
                    ?: defaultGraphId(customerId)
                    ?: defaultGraphId(SYSTEM_GRAPH_OWNER)
                    ?: return@runCatching
                graphRepository.recordAgentUse(customerId, graphId)
            }.onFailure { logger.warn("Could not count a turn on agent {}: {}", agentId ?: "(default)", it.message) }
        }
    }

    /**
     * A finished comparison run's per-provider stats, under the agent it ran
     * (resolved like [recordAgentUse]). Launched, so the stats never delay
     * the turn; a run without claims records nothing.
     */
    private fun recordProviderStats(customerId: String, agentId: String?, runId: String, activity: List<String>) {
        val stats = providerStatsService ?: return
        appScope.launch {
            runCatching {
                if (ClaimAudit.of(activity) == null) return@runCatching
                val graphId = agentId?.takeIf { it.isNotBlank() }
                    ?: defaultGraphId(customerId)
                    ?: defaultGraphId(SYSTEM_GRAPH_OWNER)
                    ?: return@runCatching
                stats.recordRun(customerId, graphId, runId, activity, java.time.Instant.now().toString())
            }.onFailure { logger.warn("Could not record provider stats of run {}: {}", runId, it.message) }
        }
    }

    /** Saves [reply]; false when its conversation was deleted while it was written: the caller still gets it, and nothing of it is kept. */
    private suspend fun saveReply(reply: Message): Boolean = try {
        conversationService.addMessageInConversation(reply)
        true
    } catch (e: ConversationRefusedException) {
        if (!e.isDeleted) throw e
        false
    }

    /** How the saves of this instance's durable runs ended, for the streams that reattach to them. */
    val replySaves = ReplySaves()

    /**
     * Takes [run] out of its conversation's pending set. One left there shows on every reload as a
     * reply still being written, so a removal the store refuses (it may be the outage that also cost
     * the reply) is tried again later.
     */
    private suspend fun removePendingRun(customerId: String, conversationId: String, run: com.genflowly.repository.PendingRun) {
        suspend fun removed() = runCatching { conversationService.removePendingRun(customerId, conversationId, run) }.getOrDefault(false)
        if (removed()) return
        appScope.launch {
            pendingRunRetryMillis.any { kotlinx.coroutines.delay(it); removed() }
        }
    }

    /**
     * Keeps the saved reply's llm step texts for its author, when any step sent
     * them. Best effort: the reply is already saved, and without the record
     * the panel still shows the excerpts in its activity log.
     */
    private suspend fun saveActivityDetails(reply: Message, details: ActivityDetails) {
        val store = activityDetails ?: return
        val record = details.record() ?: return
        runCatching { store.save(reply.customerId, reply.conversationId, reply.messageId, record) }
            .onFailure { logger.warn("Could not save the step texts of reply {}: {}", reply.messageId, it.message) }
    }

    private suspend fun defaultGraphId(owner: String): String? =
        graphRepository.getDefaultCustomerGraph(owner)?.get("graphId")?.s()

    suspend fun processTextGenerateRequest(
        aiConfig: List<AIConfig>,
        instructionId: String,
        instructionVersion: String,
        userRequestRawPrompt: String,
        conversationId: String?,
        selectedResponseId: String?,
        client: String,
        customerId: String,
        agentic: Boolean = true,
        attachments: List<AttachmentRef> = emptyList(),
        tools: List<ToolDefinition> = emptyList(),
        toolChoice: String? = null,
        toolResults: List<ToolResult> = emptyList(),
        responseSchema: kotlinx.serialization.json.JsonObject? = null,
        useLearnedPreferences: Boolean = true,
        agentId: String? = null,
        projectId: String? = null,
        developerKeyId: String? = null,
        /** The request came on the admin panel's token: its own account runs on any platform key. */
        adminPanel: Boolean = false,
        /** The ids of a request that may be sent again: what it stored already isn't made twice. */
        sent: SentTurn? = null,
    ): List<Message> {

        requireShortFields(aiConfig, instructionId, instructionVersion, selectedResponseId)
        requestValidator.validateAttachments(attachments, customerId)
        requestValidator.validateTools(tools, toolResults, aiConfig.map { it.aiVendor }, customerId)
        requireInput(responseSchema == null || tools.isEmpty(), GenerationMessage.GENERATION_SCHEMA_WITH_TOOLS)
        val agentGraph = validateAgentAccess(agentId, customerId)
        paygoCaps?.requireWithinCaps(customerId)
        // Every vendor's key before anything is saved: no key refuses the whole turn.
        val keys = coroutineScope {
            aiConfig.map { async { chatKeys.resolve(customerId, it.aiVendor, it.model, adminPanel) } }.awaitAll()
        }
        if (agentic) recordAgentUse(customerId, agentId)

        // Blank instructionId means no persona — plain chat, nothing to resolve.
        val instructionResp = resolveInstruction(customerId, instructionId, instructionVersion)
        // Memory injection is a graph concern (the MEMORY node): here we only
        // make the governance call — request consent AND the account setting.
        val systemPrompt = instructionResp?.instruction ?: ""
        val memoryEnabled = useLearnedPreferences && memoryService.getMemorySettings(customerId).useInReplies
        val effectiveInstructionId = instructionResp?.id ?: ""
        val effectiveInstructionVersion = instructionResp?.version?.toString() ?: ""
        val contextSettings = contextSnapshots?.settingsOf(customerId)
        // The prompt as it will be stored, but for its place in the conversation.
        val draft = Message(
            conversationId = conversationId.orEmpty(),
            customerId = customerId,
            client = client,
            role = "user",
            text = userRequestRawPrompt,
            attachments = attachments,
            toolResultsJson = toolResults.toResultsJson(),
            previousMessageId = selectedResponseId,
            aiConfig = aiConfig,
            systemPrompt = systemPrompt,
            instructionId = effectiveInstructionId.takeIf { it.isNotBlank() },
            instructionVersion = effectiveInstructionVersion.takeIf { it.isNotBlank() },
            developerKeyId = developerKeyId
        )
        conversationService.requireStorable(draft)
        aiConfig.forEachIndexed { index, config ->
            val model = keys[index].model
            requireMessageFits(
                userRequestRawPrompt, toolResults, attachments, config.aiVendor, model,
                modelCatalogService.resolveMaxTokens(config.aiVendor, model, config.maxTokens, streaming = false),
                ResponseFormatting.decorateSystemPrompt(systemPrompt, client, structuredOutput = responseSchema != null),
                contextSettings,
            )
        }

        // Step 1 - Fetch existing or Create new conversation, in the agent's space
        val activeConversationId = conversationService.resolveWritableConversationId(
            customerId, client, conversationId, projectId, userRequestRawPrompt, agentSpaces.spaceOf(agentGraph), sent?.conversationId
        )
        val storedPrompt = sent?.let { conversationService.getMessage(activeConversationId, it.promptId) }
        val turnStartedAt = java.time.Instant.now().toString()
        val memoryProjectId = if (memoryEnabled) {
            conversationService.getOwnedConversationProjectId(activeConversationId, customerId)
        } else null

        var actualPreviousMessageId = selectedResponseId
        if (storedPrompt == null && actualPreviousMessageId.isNullOrBlank() && !conversationId.isNullOrBlank()) {
            actualPreviousMessageId = conversationService.getLatestMessageId(activeConversationId, customerId)
        }

        // Step 2 - Create message object (retrieval-server handles RAG during generation)
        val message = draft.copy(
            messageId = sent?.promptId ?: draft.messageId, conversationId = activeConversationId,
            previousMessageId = if (storedPrompt != null) storedPrompt.previousMessageId else actualPreviousMessageId,
            sequence = storedPrompt?.sequence ?: draft.sequence, createdAt = storedPrompt?.createdAt,
        )

        // Step 4 - Add message request to conversation
        if (storedPrompt == null) {
            conversationService.addMessageInConversation(message)
            logger.info("Added Message id {} to conversation", message.messageId)
        }

        // Step 5 - Track instruction usage (strict: counts each unique conversation+instruction once)
        if (effectiveInstructionId.isNotBlank()) {
            instructionService.trackInstructionUsage(customerId, activeConversationId, effectiveInstructionId)
        }
        // Each vendor ends on its own: one that is refused or fails leaves the others their paid runs.
        val replies = coroutineScope {
            message.aiConfig.mapIndexed { index, aiConfig ->
                asyncResult {
                    val replyId = sent?.replyId(index)
                    storedPrompt?.let { conversationService.getMessage(activeConversationId, replyId!!) } ?: fetchResponseFromAIVendor(
                        aiVendor = aiConfig.aiVendor,
                        model = aiConfig.model,
                        maxTokens = aiConfig.maxTokens,
                        thinkingLevel = aiConfig.thinkingLevel,
                        message = message,
                        agentic = agentic,
                        tools = tools,
                        toolChoice = toolChoice,
                        toolResults = toolResults,
                        responseSchema = responseSchema,
                        memoryEnabled = memoryEnabled,
                        agentId = agentId,
                        memoryProjectId = memoryProjectId,
                        turnStartedAt = turnStartedAt,
                        chatKey = keys[index],
                        contextSettings = contextSettings,
                        replyId = replyId,
                    )
                }
            }.awaitAll()
        }

        if (replies.none { it.isSuccess }) throw replies.first().exceptionOrNull()!!
        return replies.mapIndexed { index, reply -> reply.getOrElse { failedReply(message, message.aiConfig[index], it) } }
    }

    /** [block]'s outcome, its failure included; only the caller's own cancellation ends the siblings too. */
    private fun <T> CoroutineScope.asyncResult(block: suspend () -> T): Deferred<Result<T>> = async {
        try {
            Result.success(block())
        } catch (e: Exception) {
            currentCoroutineContext().ensureActive()
            Result.failure(e)
        }
    }

    /** What a vendor that failed beside others that answered returns: the error worded by the server, with no id since nothing was saved. */
    private fun failedReply(message: Message, config: AIConfig, e: Throwable): Message {
        val refusal = e as? HasServerMessage
        if (refusal == null) logger.error("The {} reply of message {} failed", config.aiVendor, message.messageId, e.redactedForLog())
        else logger.warn("The {} reply of message {} was refused: {}", config.aiVendor, message.messageId, refusal.serverMessage.name)
        val error = errorResponse(refusal?.serverMessage ?: GeneralMessage.INTERNAL_ERROR, refusal?.params.orEmpty())
        return Message(
            messageId = "",
            conversationId = message.conversationId,
            customerId = message.customerId,
            client = message.client,
            role = "assistant",
            text = error.error,
            previousMessageId = message.messageId,
            aiConfig = listOf(config),
            systemPrompt = "",
            errorJson = Json.encodeToString(ErrorResponse.serializer(), error),
        )
    }


    suspend fun fetchResponseFromAIVendor(
        aiVendor: AIVendor,
        model: String,
        maxTokens: Int? = null,
        thinkingLevel: String? = null,
        message: Message,
        agentic: Boolean = true,
        tools: List<ToolDefinition> = emptyList(),
        toolChoice: String? = null,
        toolResults: List<ToolResult> = emptyList(),
        responseSchema: kotlinx.serialization.json.JsonObject? = null,
        memoryEnabled: Boolean = false,
        agentId: String? = null,
        memoryProjectId: String? = null,
        turnStartedAt: String? = null,
        /** The key the turn runs on; resolved here when the caller has none. */
        chatKey: ChatKey? = null,
        /** The account's context settings, read once for the turn. */
        contextSettings: ContextSettings? = null,
        replyId: String? = null,
    ): Message {
        var key = chatKey ?: chatKeys.resolve(message.customerId, aiVendor, model)
        // Chosen before the call so the MEMORY node can log which reply used each memory.
        val responseMessageId = replyId ?: java.util.UUID.randomUUID().toString()
        val entitlements = customerEntitlementService.getOrNull(message.customerId)

        val turnThread = turnThread(
            message, aiVendor, key.model,
            modelCatalogService.resolveMaxTokens(vendor = aiVendor, model = key.model, requested = maxTokens, streaming = false),
            ResponseFormatting.decorateSystemPrompt(message.systemPrompt, message.client, structuredOutput = responseSchema != null),
            contextSettings,
        )
        val conversationHistory = turnThread.history

        suspend fun generateOn(key: ChatKey) = retrievalService.retrieveAndGenerate(
            customerId = message.customerId,
            client = message.client,
            query = message.text,
            llmProvider = aiVendor.toProviderString(),
            llmModel = key.model,
            llmMaxTokens = modelCatalogService.resolveMaxTokens(
                vendor = aiVendor, model = key.model, requested = maxTokens, streaming = false
            ),
            conversationHistory = conversationHistory,
            systemPrompt = ResponseFormatting.decorateSystemPrompt(
                message.systemPrompt, message.client, structuredOutput = responseSchema != null
            ),
            agentic = agentic,
            queryImages = message.attachments.toImageRefs(),
            queryFiles = message.attachments.toFileRefs(),
            tools = tools.toPayloadTools(),
            toolChoice = toolChoice,
            toolResults = toolResults.toPayloadToolResults(),
            responseSchema = responseSchema,
            memoryEnabled = memoryEnabled,
            graphId = agentId,
            thinkingLevel = thinkingLevel,
            memoryContext = MemoryContext(
                project_id = memoryProjectId,
                conversation_id = message.conversationId,
                response_message_id = responseMessageId,
                turn_started_at = turnStartedAt ?: java.time.Instant.now().toString(),
            ),
            entitlements = entitlements,
            platformKeyId = key.platformKeyId,
            contextWindow = turnThread.context
        )

        val result = turnThread.hold.use {
            var answer = generateOn(key)
            while (answer.text == null && answer.toolCallsJson == null) {
                // A platform key the vendor refused or limited gives way to the vendor's next one.
                val failure = chatKeys.failureOf(key, answer)
                if (failure == KeyFailure.OTHER) break
                val next = chatKeys.next(key, failure)
                if (next == null) {
                    answer = answer.copy(errorMessage = PaygoMessage.NO_PLATFORM_KEY.text())
                    break
                }
                key = next
                answer = generateOn(key)
            }
            answer
        }

        val turnCost = costCalculationService.turnCost(
            aiVendor, key.model,
            TokenUsageBreakdown(
                inputTokens = result.inputTokens,
                outputTokens = result.outputTokens,
                cacheReadTokens = result.tokensReadFromCache,
                tokensWrittenToCache = result.tokensWrittenToCache,
                audioInputTokens = result.audioInputTokens,
                audioOutputTokens = result.audioOutputTokens,
            ),
            result.reasoningTokens,
            result.byModel,
        )
        val responseMessage = Message(
            messageId = responseMessageId,
            conversationId = message.conversationId,
            customerId = message.customerId,
            client = message.client,
            developerKeyId = message.developerKeyId,
            role = "assistant",
            // A pure tool-call response has no text — don't fake an error message
            text = result.text ?: if (result.toolCallsJson != null) "" else
                result.errorMessage ?: "No response received. Please try again.",
            toolCallsJson = result.toolCallsJson,
            // Files built-in tools produced (e.g. generated PDFs) — served for
            // download through the existing attachment endpoint.
            attachments = parseGeneratedArtifacts(result.generatedArtifactsJson),
            previousMessageId = message.messageId,
            aiConfig = listOf(AIConfig(aiVendor = aiVendor, model = key.model)),
            systemPrompt = message.systemPrompt,
            inputTokens = result.inputTokens,
            outputTokens = result.outputTokens,
            totalTokens = result.totalTokens,
            tokensReadFromCache = result.tokensReadFromCache,
            tokensWrittenToCache = result.tokensWrittenToCache,
            reasoningTokens = result.reasoningTokens,
            audioInputTokens = result.audioInputTokens?.takeIf { it > 0 },
            audioOutputTokens = result.audioOutputTokens?.takeIf { it > 0 },
            extraTokens = result.extraTokens,
            costUsd = turnCost.costUsd,
            reasoningCostUsd = turnCost.reasoningCostUsd,
            usageByModel = turnCost.shares,
            platformKeyId = key.platformKeyId,
            usageOnOtherKeys = result.onOtherKeys.takeIf { key.platformKeyId != null && it.isNotEmpty() }
                ?.let { costCalculationService.otherKeysUsage(it) },
        )

        saveReply(responseMessage)
        return responseMessage
    }
    
    data class StreamExecutionResult(
        val conversationId: String,
        val messageId: String,
        val flow: kotlinx.coroutines.flow.Flow<String>,
        val responseMessageId: String,
        /**
         * Instruction actually applied to this turn — the explicit selection or
         * the server-resolved default. Echoed to the client (X-Instruction-Id)
         * so the UI can reflect a default the caller never sent. Blank when the
         * turn ran without an instruction.
         */
        val appliedInstructionId: String = "",
        val appliedInstructionVersion: String = "",
        /** The durable run that writes the reply, once it has started; null when none does. */
        val run: Deferred<String?> = CompletableDeferred(value = null),
        /** Completes when the reply is stored, or never will be. */
        val ended: Deferred<Unit> = CompletableDeferred(Unit),
        /** An earlier request made this turn, and sees to all that follows it. */
        val isRepeat: Boolean = false,
    )

    private val sentTurns = SentTurns<StreamExecutionResult>()

    /** The turn that [start] starts, once for all requests that are [sent] under the same ids: a repeat follows the first one's reply. */
    suspend fun streamOnce(customerId: String, sent: SentTurn, start: suspend () -> StreamExecutionResult): StreamExecutionResult {
        var mine: StreamExecutionResult? = null
        // What is kept holds no frames: nobody may ever read the first one's.
        val (turn, isRepeat) = sentTurns.once(sent) { start().also { mine = it }.copy(flow = emptyFlow()) }
        if (!isRepeat) return mine!!
        logger.info("Request for reply {} came again: it gets the reply of the first", turn.responseMessageId)
        return turn.copy(flow = framesAgain(customerId, turn), isRepeat = true)
    }

    /** The frames of a turn that an earlier request started, from its first one. */
    private fun framesAgain(customerId: String, turn: StreamExecutionResult): Flow<String> = flow {
        val framer = NdjsonFramer()
        suspend fun send(chunk: StreamChunk) = framer.frame(chunk)?.let { emit(it) }
        suspend fun <T> Deferred<T>.waited(): T {
            while (withTimeoutOrNull(KEEP_ALIVE_MILLIS) { join() } == null) send(StreamChunk.KeepAlive)
            return await()
        }
        val runId = turn.run.waited()
        if (runId != null) {
            runsClient.streamRun(customerId, runId).collect { send(ChatKeyResolver.scrub(it)) }
            val isLost = replySaves.isLost(runId, turn.conversationId)
            emit(if (isLost) framer.done("error", StreamChunk.Error.of(TurnMessage.TURN_REPLY_NOT_SAVED, NOT_SAVED)) else framer.done("ok"))
            return@flow
        }
        turn.ended.waited()
        val reply = turn.conversationId.takeIf { it.isNotBlank() }?.let { conversationService.getMessage(it, turn.responseMessageId) }
        if (reply == null) {
            emit(framer.done("error", StreamChunk.Error.of(TurnMessage.TURN_FAILED, "exception")))
            return@flow
        }
        if (reply.text.isNotEmpty()) send(StreamChunk.Content(reply.text))
        reply.toolCallsJson?.let { send(StreamChunk.ToolCalls(it)) }
        reply.stopReason?.let { send(StreamChunk.StopReason(it)) }
        emit(if (reply.errorJson == null) framer.done("ok") else framer.done("error", StreamChunk.Error.of(TurnMessage.TURN_FAILED, "exception")))
    }

    suspend fun processTextGenerateStreamRequest(
        aiConfig: List<AIConfig>,
        instructionId: String,
        instructionVersion: String,
        userRequestRawPrompt: String,
        conversationId: String?,
        selectedResponseId: String?,
        client: String,
        customerId: String,
        agentic: Boolean = true,
        attachments: List<AttachmentRef> = emptyList(),
        tools: List<ToolDefinition> = emptyList(),
        toolChoice: String? = null,
        toolResults: List<ToolResult> = emptyList(),
        responseSchema: kotlinx.serialization.json.JsonObject? = null,
        useLearnedPreferences: Boolean = true,
        agentId: String? = null,
        projectId: String? = null,
        regenerateMessageId: String? = null,
        clientGenerationId: String? = null,
        developerKeyId: String? = null,
        testRun: Boolean = false,
        /** The Mac app that sent the request (see DesktopUserAgent); it runs Coding agent steps. */
        runnerId: String? = null,
        /** The request came on the admin panel's token: its own account runs on any platform key. */
        adminPanel: Boolean = false,
        /** The ids of a request that may be sent again. */
        sent: SentTurn? = null,
    ): StreamExecutionResult {

        if (testRun) {
            requireInput(!agentId.isNullOrBlank(), GenerationMessage.GENERATION_TEST_RUN_NEEDS_AGENT)
            requireInput(
                conversationId.isNullOrBlank() && selectedResponseId.isNullOrBlank() && regenerateMessageId.isNullOrBlank(),
                GenerationMessage.GENERATION_TEST_RUN_IN_CONVERSATION,
            )
        }
        requireShortFields(aiConfig, instructionId, instructionVersion, selectedResponseId)
        requestValidator.validateAttachments(attachments, customerId)
        requestValidator.validateTools(tools, toolResults, aiConfig.map { it.aiVendor }, customerId)
        requireInput(responseSchema == null || tools.isEmpty(), GenerationMessage.GENERATION_SCHEMA_WITH_TOOLS)
        val agentGraph = validateAgentAccess(agentId, customerId)
        paygoCaps?.requireWithinCaps(customerId)
        // The key before anything is saved: a turn with none is refused whole.
        val chatKey = aiConfig.firstOrNull()?.let { chatKeys.resolve(customerId, it.aiVendor, it.model, adminPanel) }
        if (agentic && !testRun) recordAgentUse(customerId, agentId)

        // Blank instructionId means no persona — plain chat, nothing to resolve.
        val instructionResp = resolveInstruction(customerId, instructionId, instructionVersion)
        // Memory injection is a graph concern (the MEMORY node): here we only
        // make the governance call — request consent AND the account setting.
        val systemPrompt = instructionResp?.instruction ?: ""
        // What the vendor sees; the messages persist the raw instruction only.
        val vendorSystemPrompt = ResponseFormatting.decorateSystemPrompt(
            systemPrompt, client, structuredOutput = responseSchema != null
        )
        val memoryEnabled = useLearnedPreferences && memoryService.getMemorySettings(customerId).useInReplies
        val effectiveInstructionId = instructionResp?.id ?: ""
        val effectiveInstructionVersion = instructionResp?.version?.toString() ?: ""
        val contextSettings = if (testRun) null else contextSnapshots?.settingsOf(customerId)
        // The prompt as it will be stored, but for its place in the conversation.
        val draft = Message(
            conversationId = conversationId.orEmpty(),
            customerId = customerId,
            client = client,
            role = "user",
            text = userRequestRawPrompt,
            attachments = attachments,
            toolResultsJson = toolResults.toResultsJson(),
            previousMessageId = selectedResponseId,
            aiConfig = aiConfig,
            systemPrompt = systemPrompt,
            instructionId = effectiveInstructionId.takeIf { it.isNotBlank() },
            instructionVersion = effectiveInstructionVersion.takeIf { it.isNotBlank() },
            developerKeyId = developerKeyId
        )
        // A test run stores no prompt, nor does a regenerated reply, whose prompt is in its conversation.
        val regenerates = !regenerateMessageId.isNullOrBlank() && !conversationId.isNullOrBlank()
        if (!testRun && !regenerates) conversationService.requireStorable(draft)
        aiConfig.firstOrNull()?.let { config ->
            val model = chatKey?.model ?: config.model
            requireMessageFits(
                userRequestRawPrompt, toolResults, attachments, config.aiVendor, model,
                modelCatalogService.resolveMaxTokens(config.aiVendor, model, config.maxTokens, streaming = true),
                vendorSystemPrompt, contextSettings,
            )
        }

        // Step 1 - Fetch existing or Create new conversation in the agent's space (a test run has none)
        val activeConversationId = if (testRun) "" else conversationService.resolveWritableConversationId(
            customerId, client, conversationId, projectId, userRequestRawPrompt, agentSpaces.spaceOf(agentGraph), sent?.conversationId
        )
        val turnStartedAt = java.time.Instant.now().toString()
        val memoryProjectId = if (memoryEnabled && !testRun) {
            conversationService.getOwnedConversationProjectId(activeConversationId, customerId)
        } else null

        // Brand-new UI conversation: kick off title generation now, in
        // parallel with the rest of the setup and the vendor stream, instead
        // of waiting for the client's POST /conversation/title round-trip
        // (that POST awaits this same job via the in-flight registry).
        // Blank-id gating means multi-vendor sibling streams (explicit id)
        // and tool continuations (blank prompt) never fire it; the client
        // gate keeps titles opt-in for developer API-key traffic.
        if (!testRun && conversationId.isNullOrBlank() && userRequestRawPrompt.isNotBlank() &&
            client == AppConfig.CLIENT_REACT_APP
        ) {
            conversationManagementService.launchTitleGenerationAsync(
                activeConversationId, customerId, userRequestRawPrompt, instructionResp?.name
            )
        }

        var actualPreviousMessageId = selectedResponseId
        var existingUserMessage: Message? = null
        if (regenerates) {
            // Regenerate click: the client told us exactly which turn's user
            // message to reuse — trust that id rather than guessing, and
            // chain the new AI reply off the SAME previousMessageId so it
            // lands in that turn's response group instead of starting a new one.
            existingUserMessage = conversationService.getMessage(activeConversationId, regenerateMessageId.orEmpty())
                ?.takeIf { it.role == "user" }
            if (existingUserMessage == null) conversationService.requireStorable(draft)
            actualPreviousMessageId = existingUserMessage?.previousMessageId ?: actualPreviousMessageId
        } else if (actualPreviousMessageId.isNullOrBlank() && !conversationId.isNullOrBlank()) {
            // A parallel per-vendor stream call for the same turn may have already
            // persisted this turn's user message — reuse it instead of chaining a
            // duplicate off it (which fragments history into per-vendor pairs).
            existingUserMessage = conversationService.findActiveTurnUserMessage(
                activeConversationId, customerId, userRequestRawPrompt, attachments.map { it.attachmentId },
                toolResults.toResultsJson()
            )
            actualPreviousMessageId = if (existingUserMessage != null) {
                existingUserMessage.previousMessageId
            } else {
                conversationService.getLatestMessageId(activeConversationId, customerId)
            }
        }

        // Step 2 - Create message object (retrieval-server handles RAG during generation)
        // Use deterministic ID to prevent duplication in DDB on retries. Attachment IDs
        // and tool results are part of the hash so same-text turns don't collide
        // (tool continuations often carry an empty prompt).
        val deterministicId = existingUserMessage?.messageId
            ?: if (testRun) java.util.UUID.randomUUID().toString()
            else MessageIds.userMessageId(
                activeConversationId, userRequestRawPrompt, actualPreviousMessageId,
                attachments.map { it.attachmentId }, toolResults.map { it.toolCallId },
            )

        // An instance that stopped since may have made the new conversation and stored the prompt for the same request.
        if (sent != null && !testRun && conversationId.isNullOrBlank()) {
            existingUserMessage = conversationService.getMessage(activeConversationId, deterministicId)
        }

        val message = draft.copy(
            messageId = deterministicId, conversationId = activeConversationId, previousMessageId = actualPreviousMessageId,
            sequence = existingUserMessage?.sequence ?: draft.sequence, createdAt = existingUserMessage?.createdAt,
        )

        // Step 3 - Add message request to conversation (skip when a parallel
        // vendor stream already persisted this turn's user message)
        if (testRun) {
            logger.info("Test run of agent {} — nothing is saved", agentId)
        } else if (existingUserMessage == null) {
            conversationService.addMessageInConversation(message)
            logger.info("Added Message id {} to conversation", message.messageId)
        } else {
            logger.info("Reusing existing user message id {} (regenerate or parallel vendor stream)", message.messageId)
        }

        // Step 4 - Track instruction usage (strict: counts each unique conversation+instruction once)
        if (effectiveInstructionId.isNotBlank() && !testRun) {
            instructionService.trackInstructionUsage(customerId, activeConversationId, effectiveInstructionId)
        }

        if (conversationId.isNullOrBlank() && existingUserMessage != null) aiConfig.firstOrNull()?.let { config ->
            val turn = StreamExecutionResult(
                activeConversationId, deterministicId, emptyFlow(), MessageIds.responseMessageId(deterministicId, config.aiVendor),
                effectiveInstructionId, effectiveInstructionVersion, isRepeat = true,
            )
            if (conversationService.getMessage(activeConversationId, turn.responseMessageId) != null) return turn.copy(flow = framesAgain(customerId, turn))
        }

        val config = aiConfig.firstOrNull() ?: run {
            logger.warn("No AI config provided in request")
            return StreamExecutionResult(
                activeConversationId, deterministicId, kotlinx.coroutines.flow.emptyFlow(), "",
                effectiveInstructionId, effectiveInstructionVersion
            )
        }

        val firstKey = chatKey ?: chatKeys.resolve(customerId, config.aiVendor, config.model, adminPanel)
        val llmProvider = config.aiVendor.toProviderString()
        val entitlements = customerEntitlementService.getOrNull(customerId)

        // The thread the model sees (the message is already saved above): whole
        // while it fits, else the latest turns behind a pinned snapshot. Its hold
        // is closed as the generation ends, so nothing that can fail comes
        // between here and its launch.
        val turnThread = turnThread(
            message, config.aiVendor, firstKey.model,
            modelCatalogService.resolveMaxTokens(config.aiVendor, firstKey.model, config.maxTokens, streaming = true),
            vendorSystemPrompt, contextSettings,
        )
        val conversationHistory = turnThread.history

        // Pre-calculate the deterministic response ID to send as a response header immediately
        val responseMessageId = MessageIds.responseMessageId(deterministicId, config.aiVendor)
        // The sibling per-model generations of this turn share the user message
        // id, which lets the retrieval-server fetch shareable tool lookups once
        // per message. A regenerate answers an old message on its own and must
        // not inherit the original generation's results.
        val turnId = deterministicId.takeIf { regenerateMessageId.isNullOrBlank() && !testRun }
        // No context on a test run: learned memories still apply, but the
        // memory-usage log (keyed by conversation and reply) records nothing.
        val memoryContext = if (testRun) null else MemoryContext(
            project_id = memoryProjectId,
            conversation_id = activeConversationId,
            response_message_id = responseMessageId,
            turn_started_at = turnStartedAt,
        )

        // Generation is DECOUPLED from the client connection: it runs on
        // appScope and pushes chunks through a buffered channel the HTTP
        // response merely relays. A client disconnect (mobile browsers kill
        // the stream when the app is backgrounded) cancels only the relay —
        // generation runs to completion and the response is persisted, so the
        // client can recover it by refetching the conversation.
        val chunkChannel = kotlinx.coroutines.channels.Channel<String>(kotlinx.coroutines.channels.Channel.UNLIMITED)
        val run = CompletableDeferred<String?>()
        val ended = CompletableDeferred<Unit>()
        val generationJob = appScope.launch {
            val emit: suspend (String) -> Unit = { chunkChannel.send(it) }
            val sb = StringBuilder()
            val framer = NdjsonFramer()
            var capturedUsage: StreamChunk.Usage? = null
            var capturedErrorMessage: String? = null
            var capturedErrorType: String? = null
            var capturedError: StreamChunk.Error? = null
            var capturedToolCallsJson: String? = null
            var capturedWebSourcesJson: String? = null
            var capturedGeneratedArtifactsJson: String? = null
            var capturedStopReason: String? = null
            val capturedActivity = mutableListOf<String>()
            // How far the activity log's clock (ms since the turn started, on the
            // retrieval server) is behind this one: the smallest gap seen, since
            // each event can only arrive after its `at`.
            var activityClockOffsetMs: Long? = null
            val capturedDetails = ActivityDetails()
            var success = false
            var cancelled = false
            // The durable run this generation added to the conversation's pending
            // set (one entry per vendor), captured so the finally removes exactly
            // this one — not the sibling vendors' still-in-flight runs.
            var pendingRunEntry: com.genflowly.repository.PendingRun? = null
            var durableRunId: String? = null
            val startedAt = java.time.Instant.now()
            // The agent version a test run runs, known before it starts: the person's draft, else the published one.
            var testRunVersion: Pair<Int, Boolean>? = null
            // The key this attempt runs on: a platform key the vendor refuses or
            // limits gives way to the vendor's next one, and the turn starts over.
            var key = firstKey
            // The request's vendor on the key's model: a locked platform key pins it.
            var turnConfig = config.copy(model = key.model)

            /** Captures [received] for persistence and relays its frame to the client. */
            suspend fun relay(received: StreamChunk) {
                val chunk = ChatKeyResolver.scrub(received)
                // Capture for persistence; the client frame is produced by the
                // shared StreamChunk.toNdjsonFrame() so the live and reattach
                // streams emit an identical wire protocol.
                when (chunk) {
                    is StreamChunk.Content -> sb.append(chunk.text)
                    // The round that just streamed ended in in-graph tool
                    // calls — its text was a preamble, not the answer.
                    // Drop it so the persisted message text holds only the
                    // final round; the preamble is kept in the activity
                    // log (the llm step's reasoning) inside capturedActivity.
                    is StreamChunk.ContentReset -> sb.setLength(0)
                    is StreamChunk.RunRestarted -> {
                        sb.setLength(0)
                        capturedActivity.clear()
                        activityClockOffsetMs = null
                        capturedDetails.clear()
                        capturedStopReason = null
                        capturedToolCallsJson = null
                        capturedWebSourcesJson = null
                        capturedGeneratedArtifactsJson = null
                        capturedUsage = null
                        capturedErrorMessage = null
                        capturedErrorType = null
                        capturedError = null
                    }
                    // Last writer wins: only the terminal round emits this,
                    // and after a content_reset any earlier round's reason is
                    // moot — so the final value is the turn's real stop reason.
                    is StreamChunk.StopReason -> capturedStopReason = chunk.reason
                    is StreamChunk.Activity -> {
                        ActivityLog.atOf(chunk.json)?.let { at ->
                            val offset = System.currentTimeMillis() - at
                            activityClockOffsetMs = minOf(activityClockOffsetMs ?: offset, offset)
                        }
                        if (!chunk.liveOnly) capturedActivity.add(chunk.json)
                    }
                    is StreamChunk.ActivityDetail -> capturedDetails.add(chunk.json)
                    is StreamChunk.ToolCalls -> capturedToolCallsJson = chunk.json
                    is StreamChunk.WebSources -> capturedWebSourcesJson = chunk.json
                    is StreamChunk.GeneratedArtifacts ->
                        // Several per turn, and a file can come twice; each is kept once.
                        capturedGeneratedArtifactsJson = mergeGeneratedArtifacts(capturedGeneratedArtifactsJson, chunk.json)
                    is StreamChunk.Usage -> capturedUsage = chunk
                    is StreamChunk.Error -> {
                        // Vendor failure surfaced mid-stream — the concise reason is
                        // relayed (below) and any partial text is kept and persisted.
                        capturedErrorMessage = chunk.message
                        capturedErrorType = chunk.errorType ?: "provider_error"
                        capturedError = chunk.copy(errorType = capturedErrorType)
                        logger.warn(
                            "Generation {} failed mid-stream ({}): {}",
                            responseMessageId, capturedErrorType, chunk.message
                        )
                    }
                    is StreamChunk.AwaitingInput ->
                        logger.info("Generation {} awaiting input: {}", responseMessageId, chunk.logSummary())
                    is StreamChunk.RunStarted, is StreamChunk.Position, is StreamChunk.KeepAlive -> {}
                }
                framer.frame(chunk)?.let { emit(it) }
            }

            try {
                if (testRun) testRunVersion = testRunVersionOf(customerId, agentId)
                while (true) {
                    val resolvedMaxTokens = modelCatalogService.resolveMaxTokens(
                        vendor = config.aiVendor,
                        model = key.model,
                        requested = config.maxTokens,
                        streaming = true
                    )
                    // Stateless /retrieve stream (the default path). The retrieval
                    // server reads the key by customer id or platform key id.
                    fun statelessStream(): Flow<StreamChunk> = retrievalService.retrieveAndGenerateStream(
                        customerId = customerId,
                        client = client,
                        query = userRequestRawPrompt,
                        llmProvider = llmProvider,
                        llmModel = key.model,
                        llmMaxTokens = resolvedMaxTokens,
                        conversationHistory = conversationHistory,
                        systemPrompt = vendorSystemPrompt,
                        agentic = agentic,
                        queryImages = attachments.toImageRefs(),
                        queryFiles = attachments.toFileRefs(),
                        tools = tools.toPayloadTools(),
                        toolChoice = toolChoice,
                        toolResults = toolResults.toPayloadToolResults(),
                        responseSchema = responseSchema,
                        memoryEnabled = memoryEnabled,
                        graphId = agentId,
                        thinkingLevel = config.thinkingLevel,
                        memoryContext = memoryContext,
                        entitlements = entitlements,
                        turnId = turnId,
                        platformKeyId = key.platformKeyId,
                        contextWindow = turnThread.context
                    )
                    // Durable /runs path: every agentic chat starts a durable background
                    // run and reattaches to its event stream. Credentials are NOT sent —
                    // the retrieval-server resolves them from DynamoDB by customer_id, so
                    // no secret is checkpointed (DURABLE_AGENTS_DBOS_PLAN §5.5); a run on
                    // a platform key carries only its id. A run that the engine doesn't have
                    // (including a retrieval-server without DATABASE_URL, which answers 503)
                    // degrades to the stateless stream so a chat is never lost.
                    val generationFlow: Flow<StreamChunk> =
                        if (agentic) {
                            val startedRunId = runsClient.startRun(
                                customerId = customerId,
                                client = client,
                                query = userRequestRawPrompt,
                                llmProvider = llmProvider,
                                llmModel = key.model,
                                llmMaxTokens = resolvedMaxTokens,
                                conversationHistory = conversationHistory,
                                systemPrompt = vendorSystemPrompt,
                                agentic = agentic,
                                queryImages = attachments.toImageRefs(),
                                queryFiles = attachments.toFileRefs(),
                                tools = tools.toPayloadTools(),
                                toolChoice = toolChoice,
                                toolResults = toolResults.toPayloadToolResults(),
                                responseSchema = responseSchema,
                                memoryEnabled = memoryEnabled,
                                graphId = agentId,
                                thinkingLevel = config.thinkingLevel,
                                memoryContext = memoryContext,
                                entitlements = entitlements,
                                turnId = turnId,
                                // A turn that starts over on another key is another run.
                                runId = if (testRun) TestRuns.newRunId(customerId) else sent?.runId?.takeIf { key === firstKey },
                                testRun = testRun,
                                graphSnapshot = if (testRun) draftToRun(customerId, agentId) else null,
                                runnerId = runnerId,
                                codingPreference = runnerId?.let { codingPreferenceOf(customerId, activeConversationId, agentId, testRun) },
                                codingInstruction = runnerId?.let { codingInstructionOf(instructionResp) },
                                platformKeyId = key.platformKeyId,
                                contextWindow = turnThread.context,
                            )
                            durableRunId = startedRunId
                            if (startedRunId != null) {
                                // Register for durable cancel FIRST — addPendingRun below
                                // suspends, and a user cancel landing in that gap would
                                // otherwise stop only the relay, leaking the background run.
                                activeRunIds[responseMessageId] = startedRunId
                                run.complete(startedRunId)
                                // Add this run to the conversation's pending set (one entry
                                // per vendor) for reload rediscovery ("assistant is mid-run");
                                // best-effort. Carries the deterministic responseMessageId +
                                // vendor/model so a reload renders and reattaches this card.
                                if (!testRun) {
                                    val entry = com.genflowly.repository.PendingRun(
                                        responseMessageId, startedRunId, config.aiVendor.name, key.model, author = customerId,
                                        onMac = runnerId != null,
                                    )
                                    pendingRunEntry = entry
                                    replySaves.started(startedRunId)
                                    runCatching { conversationService.addPendingRun(customerId, activeConversationId, entry) }
                                        .onFailure { logger.warn("Failed to persist pending run {} on conversation {}: {}", startedRunId, activeConversationId, it.message) }
                                }
                                runsClient.streamRun(customerId, startedRunId)
                            } else {
                                logger.warn("Durable run start failed for conversation {} — falling back to stateless stream", activeConversationId)
                                statelessStream()
                            }
                        } else {
                            statelessStream()
                        }
                    // A platform key's 401 or 429 ends the attempt there; the
                    // error is not relayed, since the turn goes on on another key.
                    var keyFailure = KeyFailure.OTHER
                    generationFlow
                        .takeWhile { chunk ->
                            keyFailure = (chunk as? StreamChunk.Error)?.let { chatKeys.failureOf(key, it) } ?: KeyFailure.OTHER
                            keyFailure == KeyFailure.OTHER
                        }
                        .collect { relay(it) }
                    if (keyFailure == KeyFailure.OTHER) break
                    // The attempt's run is over; the next attempt registers its own.
                    activeRunIds.remove(responseMessageId)
                    pendingRunEntry?.let { entry ->
                        replySaves.ended(entry.runId, activeConversationId, isLost = false)
                        removePendingRun(customerId, activeConversationId, entry)
                    }
                    pendingRunEntry = null
                    val next = chatKeys.next(key, keyFailure)
                    if (next == null) {
                        relay(ChatKeyResolver.noPlatformKeyError())
                        break
                    }
                    logger.warn("Generation {} starts over on platform key {} ({})", responseMessageId, next.platformKeyId, keyFailure)
                    relay(StreamChunk.RunRestarted)
                    key = next
                    turnConfig = config.copy(model = key.model)
                }
                success = true
            } catch (e: kotlinx.coroutines.CancellationException) {
                // Explicit user cancel (cancelGeneration) — keep the partial text.
                cancelled = true
                capturedStopReason = STOP_REASON_CANCELLED
                // Steps still open end now, so the turn's time is when it was stopped.
                activityClockOffsetMs?.let { offset ->
                    capturedActivity.addAll(ActivityLog.stoppedOpenSteps(capturedActivity, System.currentTimeMillis() - offset))
                }
                logger.info("Generation {} cancelled — persisting {} streamed char(s)", responseMessageId, sb.length)
            } catch (e: Exception) {
                // The failure's text stays in the log: the client and the saved reply get the code.
                logger.error("Error during streaming", e.redactedForLog())
                val failure = StreamChunk.Error.of(if (e is EngineAnswerLostException) TurnMessage.TURN_CONNECTION_LOST else TurnMessage.TURN_FAILED, "exception")
                capturedErrorMessage = capturedErrorMessage ?: failure.message
                capturedErrorType = capturedErrorType ?: "exception"
                capturedError = capturedError ?: failure
                runCatching { framer.frame(failure)?.let { emit(it) } }
            } finally {
                val responseText = sb.toString()
                logger.info(
                    "Stream completed for conversation {}. Length: {} input_tokens={} output_tokens={} total_tokens={}",
                    message.conversationId, responseText.length,
                    capturedUsage?.inputTokens, capturedUsage?.outputTokens, capturedUsage?.totalTokens
                )
                val interrupted = capturedStopReason == STOP_REASON_INTERRUPTED
                // A stopped, interrupted or failed reply is kept even with no
                // text (stopped while thinking, after a tool-call preamble was
                // reset, or a step that failed), so the vendor's card, its note
                // or error and its activity log survive a reload.
                val answered = responseText.isNotEmpty() || capturedToolCallsJson != null || interrupted
                // True while a reply that belongs in the conversation is not stored.
                var unsaved = !testRun && (cancelled || (success && (answered || capturedError != null)))
                try {
                // NonCancellable: after a user cancel this coroutine is dead —
                // persistence of the partial text must still run.
                kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) {
                val turnCost = capturedUsage?.let {
                    costCalculationService.turnCost(
                        turnConfig.aiVendor, turnConfig.model,
                        TokenUsageBreakdown(
                            inputTokens = it.inputTokens,
                            outputTokens = it.outputTokens,
                            cacheReadTokens = it.tokensReadFromCache,
                            tokensWrittenToCache = it.tokensWrittenToCache,
                            audioInputTokens = it.audioInputTokens,
                            audioOutputTokens = it.audioOutputTokens,
                        ),
                        it.reasoningTokens,
                        it.byModel,
                    )
                }
                val responseMessage = Message(
                    messageId = responseMessageId,
                    conversationId = message.conversationId,
                    customerId = message.customerId,
                    client = message.client,
                    developerKeyId = message.developerKeyId,
                    role = "assistant",
                    text = responseText,
                    toolCallsJson = capturedToolCallsJson,
                    webSourcesJson = capturedWebSourcesJson,
                    attachments = parseGeneratedArtifacts(capturedGeneratedArtifactsJson),
                    previousMessageId = message.messageId,
                    aiConfig = listOf(turnConfig),
                    systemPrompt = message.systemPrompt,
                    inputTokens = capturedUsage?.inputTokens,
                    outputTokens = capturedUsage?.outputTokens,
                    totalTokens = capturedUsage?.totalTokens,
                    tokensReadFromCache = capturedUsage?.tokensReadFromCache,
                    tokensWrittenToCache = capturedUsage?.tokensWrittenToCache,
                    reasoningTokens = capturedUsage?.reasoningTokens,
                    audioInputTokens = capturedUsage?.audioInputTokens?.takeIf { it > 0 },
                    audioOutputTokens = capturedUsage?.audioOutputTokens?.takeIf { it > 0 },
                    extraTokens = capturedUsage?.extraTokens.orEmpty(),
                    costUsd = turnCost?.costUsd,
                    reasoningCostUsd = turnCost?.reasoningCostUsd,
                    usageByModel = turnCost?.shares.orEmpty(),
                    activityJson = ActivityLog.toPersistedJson(capturedActivity),
                    stopReason = capturedStopReason,
                    errorJson = capturedError?.let(::errorJsonOf),
                    platformKeyId = key.platformKeyId,
                    usageOnOtherKeys = capturedUsage?.onOtherKeys?.takeIf { key.platformKeyId != null && it.isNotEmpty() }
                        ?.let { costCalculationService.otherKeysUsage(it) },
                )
                if (unsaved) {
                    val stored = saveReply(responseMessage)
                    // Dropped with its deleted conversation is an end too: nothing of it was to be kept.
                    unsaved = false
                    if (stored) saveActivityDetails(responseMessage, capturedDetails)
                    if (success && !cancelled && answered) recordProviderStats(customerId, agentId, durableRunId ?: responseMessageId, capturedActivity.toList())
                }
                // A test run's reply isn't saved, but its calls cost what a
                // chat's do, so they count in usage all the same.
                if (testRun) {
                    runCatching { usageRollupRepository?.incrementLlmUsage(responseMessage) }
                        .onFailure { logger.warn("Failed to record usage for test run {}", responseMessageId, it) }
                    // Kept with the agent until deleted, so runs can be reopened and compared. One whose
                    // version couldn't be read never ran, and would say it ran another.
                    testRunVersion?.let { (version, draft) -> runCatching {
                        val activity = capturedActivity.mapNotNull { runCatching { Json.parseToJsonElement(it) }.getOrNull() }
                        testRunStore?.save(
                            customerId,
                            com.genflowly.models.api.SavedTestRunDetail(
                                run = com.genflowly.models.api.SavedTestRun(
                                    id = "$startedAt#${durableRunId ?: responseMessageId}",
                                    graphId = agentId!!,
                                    question = userRequestRawPrompt.take(MAX_SAVED_QUESTION_CHARS),
                                    version = version,
                                    draft = draft,
                                    vendor = config.aiVendor.name,
                                    model = turnConfig.model,
                                    startedAt = startedAt.toString(),
                                    durationMs = turnDurationMs(activity) ?: java.time.Duration.between(startedAt, java.time.Instant.now()).toMillis(),
                                    status = when {
                                        cancelled -> "stopped"
                                        capturedErrorMessage != null || !success -> "failed"
                                        else -> "done"
                                    },
                                    inputTokens = responseMessage.inputTokens?.toLong(),
                                    outputTokens = responseMessage.outputTokens?.toLong(),
                                    costUsd = responseMessage.costUsd,
                                ),
                                response = responseText,
                                activity = activity,
                                error = capturedErrorMessage,
                                stopReason = capturedStopReason,
                                details = capturedDetails.steps(),
                            ),
                        )
                    }.onFailure { logger.warn("Failed to save test run {} of agent {}", responseMessageId, agentId, it) } }
                }
                }
                } catch (e: Exception) {
                    logger.error("Failed to persist streamed response $responseMessageId", e)
                } finally {
                    // Durable run finished — remove just this run from the pending set
                    // (the other vendors' in-flight runs stay reattachable), saved or not.
                    // No-op when no durable run was started (stateless path / start failure).
                    pendingRunEntry?.let { entry ->
                        replySaves.ended(entry.runId, activeConversationId, isLost = unsaved)
                        kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) {
                            removePendingRun(customerId, activeConversationId, entry)
                        }
                    }
                    // A reply that ended in an error of its own says that one.
                    val notSaved = unsaved && (cancelled || capturedErrorMessage == null)
                    // Terminal frame BEFORE close: without an explicit status the
                    // client can't tell "generation finished" from "the connection
                    // died mid-response" — both look like a clean stream end — and
                    // would silently treat a truncated answer as complete.
                    val doneStatus = when {
                        notSaved -> "error"
                        cancelled -> "cancelled"
                        capturedErrorMessage != null -> "error"
                        success -> "ok"
                        else -> "error"
                    }
                    // One increment per generation outcome. Failures carry the
                    // failure KIND as status (transport_error, rate_limit, …) —
                    // mid-stream deaths never become an HTTP 5xx (the response
                    // already streamed as 200), so this counter is the only
                    // alertable signal for them.
                    Metrics.count(
                        "generation_total", 1.0,
                        "status" to when {
                            notSaved -> NOT_SAVED
                            doneStatus == "error" -> capturedErrorType ?: "error"
                            capturedStopReason == STOP_REASON_INTERRUPTED -> STOP_REASON_INTERRUPTED
                            else -> doneStatus
                        },
                        "vendor" to config.aiVendor.metricVendor(),
                        "model" to turnConfig.model,
                        "path" to GenerationPath.KOTLIN.label,
                    )
                    val doneError = if (notSaved) StreamChunk.Error.of(TurnMessage.TURN_REPLY_NOT_SAVED, NOT_SAVED) else capturedError
                    runCatching { emit(framer.done(doneStatus, doneError)) }
                    // Close AFTER persistence so a connected client's stream end
                    // implies the message is queryable (usage fetch follows it).
                    chunkChannel.close()
                }
            }
        }
        val activeGeneration = ActiveGeneration(customerId, responseMessageId, generationJob)
        activeGenerations[responseMessageId] = activeGeneration
        clientGenerationId?.takeIf { it.isNotBlank() }?.let { activeGenerations[it] = activeGeneration }
        generationJob.invokeOnCompletion {
            turnThread.hold.close()
            run.complete(null)
            ended.complete(Unit)
            activeGenerations.remove(responseMessageId)
            clientGenerationId?.let { activeGenerations.remove(it) }
            activeRunIds.remove(responseMessageId)
        }
        // A Stop that raced ahead of this registration was parked — honor it now.
        if (consumePreCancel(customerId, clientGenerationId) || consumePreCancel(customerId, responseMessageId)) {
            logger.info("Generation {} was pre-cancelled before registration — cancelling now", responseMessageId)
            generationJob.cancel(kotlinx.coroutines.CancellationException("Cancelled by user"))
        }
        // receiveAsFlow, not consumeAsFlow: the latter cancels chunkChannel
        // when the collector (the HTTP relay) disconnects, which propagates
        // back into generationJob's chunkChannel.send() and kills generation
        // itself — defeating the AppScope decoupling above.
        val flow = chunkChannel.receiveAsFlow()

        return StreamExecutionResult(
            activeConversationId,
            deterministicId,
            flow,
            responseMessageId,
            effectiveInstructionId,
            effectiveInstructionVersion,
            run,
            ended,
        )
    }

    /** The agent version [customerId]'s test run of [agentId] runs, and whether it's their draft of it. */
    private suspend fun testRunVersionOf(customerId: String, agentId: String?): Pair<Int, Boolean>? {
        if (agentId.isNullOrBlank()) return null
        entityVersions?.getDraft(com.genflowly.models.VersionedType.AGENT, agentId, customerId)?.let { return it.baseVersion to true }
        val published = graphRepository.getCustomerGraph(agentId)
        return (published?.get(LATEST_VERSION_KEY)?.n()?.toIntOrNull() ?: 1) to false
    }

    /**
     * The caller's draft of [agentId] as the retrieval server builds an agent
     * ({"graph": ..., "nodes": [...]}), so Try it runs what they are editing;
     * null when they have none and the published agent runs.
     */
    private suspend fun draftToRun(customerId: String, agentId: String?): JsonObject? {
        if (agentId.isNullOrBlank()) return null
        val draft = entityVersions?.getDraft(com.genflowly.models.VersionedType.AGENT, agentId, customerId) ?: return null
        val graph = try {
            draftJson.decodeFromString(com.genflowly.models.api.EditorGraph.serializer(), draft.snapshot)
        } catch (e: Exception) {
            logger.warn("Draft of agent {} by {} can't be read; running the published agent", agentId, customerId)
            return null
        }
        logger.info("Test run of agent {} runs {}'s draft (from v{})", agentId, customerId, draft.baseVersion)
        return kotlinx.serialization.json.buildJsonObject {
            put("graph", kotlinx.serialization.json.buildJsonObject {
                put("graphId", JsonPrimitive(agentId))
                put("customerId", JsonPrimitive(customerId))
                put("name", JsonPrimitive(graph.name))
                put("entryPoint", JsonPrimitive(graph.entryPoint))
                put("edges", JsonPrimitive(graph.edges))
                put("maxIterations", JsonPrimitive(graph.maxIterations))
                put("nodeIds", JsonArray(graph.nodes.map { JsonPrimitive(it.nodeId) }))
                graph.inputName?.let { put("inputName", JsonPrimitive(it)) }
                graph.category?.let { put("category", JsonPrimitive(it)) }
            })
            put("nodes", JsonArray(graph.nodes.map { node ->
                kotlinx.serialization.json.buildJsonObject {
                    put("nodeId", JsonPrimitive(node.nodeId))
                    put("customerId", JsonPrimitive(customerId))
                    put("nodeType", JsonPrimitive(node.nodeType))
                    put("name", JsonPrimitive(node.name))
                    put("config", JsonPrimitive(node.config))
                }
            }))
        }
    }

    private val draftJson = Json { ignoreUnknownKeys = true }
}

/** A stream error as a saved reply keeps it: the message the apps translate by its code. */
internal fun errorJsonOf(error: StreamChunk.Error): String = buildJsonObject {
    put("error", error.message)
    error.code?.let { put("code", it) }
    if (error.params.isNotEmpty()) putJsonObject("params") { error.params.forEach { (key, value) -> put(key, value) } }
    error.detail?.let { put("detail", it) }
}.toString()

/** Stop reason persisted on a reply the user stopped; the clients show a "you stopped" note. */
private const val STOP_REASON_CANCELLED = "cancelled"

/** How much of a test run's question its saved run keeps. */
private const val MAX_SAVED_QUESTION_CHARS = 4000

/** The kind of a reply that was written and could not be stored: `generation_total`'s status, and the error's type. */
private const val NOT_SAVED = "not_saved"

/** How often a stream that waits says so. */
private const val KEEP_ALIVE_MILLIS = 15_000L

/** The run's own time, as its activity log ends it; what the live run and its log show. */
internal fun turnDurationMs(activity: List<JsonElement>): Long? = activity
    .filterIsInstance<JsonObject>()
    .lastOrNull { (it["type"] as? JsonPrimitive)?.content == "turn.end" }
    ?.let { (it["duration_ms"] as? JsonPrimitive)?.content?.toLongOrNull() }

private fun String.toJsonStringValue(): String = buildString {
    append('"')
    for (c in this@toJsonStringValue) {
        when (c) {
            '"'  -> append("\\\"")
            '\\' -> append("\\\\")
            '\n' -> append("\\n")
            '\r' -> append("\\r")
            '\t' -> append("\\t")
            else -> append(c)
        }
    }
    append('"')
}
