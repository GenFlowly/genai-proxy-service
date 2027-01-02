package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.models.ContextSettings
import com.genflowly.models.Message
import com.genflowly.models.RequestType
import com.genflowly.models.isImageAttachmentMediaType
import com.genflowly.models.isPdfAttachmentMediaType
import com.genflowly.observability.Metrics
import com.genflowly.repository.MOST_GAPS
import com.genflowly.repository.ContextSnapshot
import com.genflowly.repository.ContextSnapshotRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.MessageHead
import com.genflowly.repository.TurnIds
import com.genflowly.utils.SourceRedaction
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.slf4j.LoggerFactory

/** How one fold ended; [terminal] outcomes are final, the others retry from the pending row. */
enum class FoldStatus(val terminal: Boolean) {
    OK(true),
    EXISTS(true),
    DISABLED(true),
    NOT_A_REPLY(true),
    GONE(true),
    UNRESOLVED(true),
    NO_API_KEY(true),
    ERROR(false),
}

/**
 * Running context snapshots of conversation branches (§1 of the context
 * plan). When a turn starts on a reply that is at least C turns past the
 * newest snapshot on its branch, the turns since are folded into that
 * snapshot in the background by the CONTEXT_SNAPSHOT request agent, on the
 * customer's key and their snapshot model; every K-th snapshot (or one whose
 * predecessor is missing or unreadable) is rebuilt from the raw transcript
 * instead. One call per C turns, with bounded input (the previous document
 * and C truncated turns) and output (the size setting).
 *
 * Durable like memory extraction: the fold is queued as a pending row before
 * it runs, one per reply whichever vendor's stream asked first, and the
 * reconciler retries rows a crash or a failure left. Nothing here ever
 * reaches the user: a failed fold only means the next turns pin an older
 * snapshot, with a few more turns verbatim.
 */
class ContextSnapshotService(
    private val snapshots: ContextSnapshotRepository,
    private val conversations: ConversationRepository,
    private val profiles: CustomerProfileRepository,
    private val agentResolutionService: AgentResolutionService,
    private val generationAgentExecutor: GenerationAgentExecutor,
    private val costCalculationService: CostCalculationService,
    private val appScope: AppScope,
    /** May log snapshot content when LOG_CONTENT=true outside production (ServingConfig.contentLoggingFromEnv); else ids and counts only. */
    logContent: Boolean = false,
) {
    private val logContent = logContent && com.genflowly.config.ServingConfig.contentLoggingFromEnv
    private val logger = LoggerFactory.getLogger(ContextSnapshotService::class.java)
    private val json = Json { ignoreUnknownKeys = true; isLenient = true; encodeDefaults = false }
    private val inFlight = ConcurrentHashMap.newKeySet<String>()

    private val folding = kotlinx.coroutines.sync.Semaphore(MAX_FOLDS_AT_ONCE)

    /** The customer's context settings; the defaults when they can't be read, so a turn never fails on them. */
    suspend fun settingsOf(customerId: String): ContextSettings = try {
        profiles.getContextSettings(customerId)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        logger.warn("Context settings of {} unreadable, using the defaults: {}", customerId, e.message)
        ContextSettings()
    }

    /** The thread one turn of [conversationId] sends, within [threadRoom] and what [hasRoom] lets it hold (see [ContextWindowBuilder]). */
    suspend fun buildWindow(
        conversationId: String,
        previousMessageId: String?,
        current: Message,
        settings: ContextSettings,
        threadRoom: ThreadRoom,
        hasRoom: (Message) -> Boolean = { true },
    ): ContextWindow = ContextWindowBuilder(
        loadMessage = ThreadReader(conversations, conversationId)::message,
        loadSnapshot = { replyId -> snapshots.get(conversationId, replyId) },
        hasRoom = hasRoom,
        loadBefore = { child -> conversations.getThreadMessageBefore(conversationId, child) },
    ).build(previousMessageId, current, settings, threadRoom)

    /**
     * A turn started on [replyId]: queues and launches the fold up to it when
     * the branch is at least C turns past its newest snapshot. Returns at
     * once; the work runs in the background. A fold keeps every message
     * [window] read for as long as the model takes, so only
     * [MAX_FOLDS_AT_ONCE] run here together; the others stay queued for the
     * reconciler, which takes them one by one.
     */
    fun onTurnStarted(customerId: String, conversationId: String, replyId: String?, window: ContextWindow, settings: ContextSettings) {
        if (!settings.enabled || replyId.isNullOrBlank()) return
        if (window.read[replyId]?.role != "assistant") return
        if (window.turnsSinceSnapshot < settings.turnsPerSnapshot) return
        appScope.launch {
            try {
                val queued = snapshots.claimPending(customerId, conversationId, replyId, Instant.now().plusSeconds(PENDING_BACKSTOP_SECONDS))
                if (!queued) return@launch
                if (!folding.tryAcquire()) return@launch
                try {
                    foldAndSettle(customerId, conversationId, replyId, window.read)
                } finally {
                    folding.release()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Metrics.count("snapshot_update_total", 1.0, "status" to "queue_failed")
                logger.warn("Could not queue the context snapshot of {} at {}: {}", conversationId, replyId, e.message)
            }
        }
    }

    /** Startup hook: every [RECONCILER_INTERVAL_SECONDS], runs the queued folds that are due. */
    fun startPendingReconciler() {
        appScope.launch {
            logger.info("Context-snapshot reconciler started (every {}s)", RECONCILER_INTERVAL_SECONDS)
            while (true) {
                try {
                    processDuePending()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    logger.warn("Context-snapshot sweep failed: {}", e.message)
                }
                delay(RECONCILER_INTERVAL_SECONDS * 1000)
            }
        }
    }

    /** One reconciler sweep. */
    internal suspend fun processDuePending() {
        for (pending in snapshots.duePending(Instant.now(), RECONCILER_BATCH_SIZE)) {
            val attempts = snapshots.startPendingAttempt(pending.conversationId, pending.replyId, RETRY_DELAY_SECONDS) ?: continue
            if (attempts > MAX_ATTEMPTS) {
                Metrics.count("snapshot_update_total", 1.0, "status" to "attempts_exhausted")
                logger.warn("Giving up on the context snapshot of {} at {} after {} attempt(s)", pending.conversationId, pending.replyId, attempts - 1)
                runCatching { snapshots.deletePending(pending.conversationId, pending.replyId) }
                continue
            }
            foldAndSettle(pending.customerId, pending.conversationId, pending.replyId, emptyMap())
        }
    }

    /** Runs one fold and settles its pending row: gone when final, kept for the reconciler when retryable. */
    internal suspend fun foldAndSettle(customerId: String, conversationId: String, replyId: String, read: Map<String, Message>) {
        if (!inFlight.add(replyId)) return
        try {
            val status = try {
                Metrics.tracked("snapshot_update") { fold(customerId, conversationId, replyId, read) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: RequestAgentUnresolvedException) {
                FoldStatus.UNRESOLVED
            } catch (e: NoCustomerAIKeyException) {
                FoldStatus.NO_API_KEY
            } catch (e: Exception) {
                logger.warn("Context snapshot of {} at {} failed, kept for a retry: {}", conversationId, replyId, e.message)
                FoldStatus.ERROR
            }
            Metrics.count("snapshot_update_total", 1.0, "status" to status.name.lowercase())
            if (status.terminal) runCatching { snapshots.deletePending(conversationId, replyId) }
        } finally {
            inFlight.remove(replyId)
        }
    }

    /**
     * Folds the branch of [conversationId] up to [replyId] into a snapshot:
     * the turns since the newest snapshot on the branch into that one, or
     * the transcript's when it is a rebuild. Of a longer branch than a rebuild
     * shows ([FoldInput.mostShown]) the older turns are only counted and named,
     * without reading their content. [read] holds messages already read this turn.
     */
    internal suspend fun fold(customerId: String, conversationId: String, replyId: String, read: Map<String, Message>): FoldStatus {
        val settings = profiles.getContextSettings(customerId)
        if (!settings.enabled) return FoldStatus.DISABLED
        if (snapshots.get(conversationId, replyId) != null) {
            conversations.markContextSnapshot(conversationId, replyId)
            return FoldStatus.EXISTS
        }
        suspend fun load(id: String) = (read[id] ?: conversations.getThreadMessage(conversationId, id))?.let(FoldInput::shown)

        val reply = load(replyId) ?: return FoldStatus.GONE
        if (reply.role != "assistant") return FoldStatus.NOT_A_REPLY

        val newestFirst = mutableListOf(reply)
        val seen = mutableSetOf(reply.messageId)
        var child: Message = reply
        var gaps = 0
        var turnsRead = 1
        /** The newest reply that isn't read, because as many turns are as a rebuild shows. */
        var unread: String? = null
        suspend fun older(): Message? {
            val id = child.previousMessageId?.takeIf { it.isNotBlank() && it !in seen && unread == null } ?: return null
            val message = load(id)
                ?: (if (gaps++ < MOST_GAPS) conversations.getThreadMessageBefore(conversationId, child) else null)?.let(FoldInput::shown)?.takeIf { it.messageId !in seen }
                ?: return null
            if (message.role == "assistant" && turnsRead++ == FoldInput.mostShown(settings.turnsPerSnapshot)) {
                unread = message.messageId
                return null
            }
            seen.add(message.messageId)
            child = message
            return message
        }

        // Back from the reply to the newest earlier snapshot on the branch (or the start).
        var found: Message? = null
        while (found == null) {
            val message = older() ?: break
            if (message.role == "assistant" && message.contextSnapshot) found = message else newestFirst.add(message)
        }
        val previousReply = found
        val previous = previousReply?.let { snapshots.get(conversationId, it.messageId) }
            ?.takeIf { it.replyId == previousReply.messageId && it.turn > 0 }
        val rebuild = previous == null || previous.foldsSinceRebuild + 1 >= settings.rebuildEvery
        if (rebuild && previousReply != null) {
            // The previous snapshot's turns too.
            newestFirst.add(previousReply)
            while (true) newestFirst.add(older() ?: break)
        }
        val unreadTurns = unread?.let { countedTurns(conversationId, it, customerId) }
        val firstTurn = if (rebuild) 1 else previous!!.turn + 1
        val turns = turnsOf(newestFirst.reversed(), firstTurn + (unreadTurns?.count ?: 0))
        if (turns.isEmpty()) return FoldStatus.NOT_A_REPLY
        val lastTurn = turns.last().number

        val caps = SnapshotCaps.of(settings.snapshotSize)
        val input = FoldInput.render(turns, rebuild, settings.turnsPerSnapshot, firstTurn)
        // A rebuild too long to show whole still has the previous snapshot for the turns it leaves out.
        val previousDoc = previous?.takeIf { !rebuild || input.firstShownTurn > firstTurn }?.doc
        val agent = agentResolutionService.resolve(RequestType.CONTEXT_SNAPSHOT, customerId)
        val startedAt = Instant.now()
        val answer = generationAgentExecutor.executeDetailedOnModel(
            agent = agent,
            variables = mapOf(
                "mode" to if (rebuild) "rebuild" else "fold",
                "limits" to caps.describe(),
                "previousSnapshot" to (previousDoc?.let { json.encodeToString(SnapshotDoc.serializer(), it) } ?: "none"),
                "firstTurn" to input.firstShownTurn.toString(),
                "lastTurn" to lastTurn.toString(),
                "turns" to input.text,
            ),
            customerId = customerId,
            operationName = "context_snapshot",
            responseSchema = SnapshotDoc.SCHEMA,
            model = settings.snapshotModel,
            maxTokens = caps.hardCapTokens * OUTPUT_TOKENS_PER_RENDERED_TOKEN,
        ) { text -> parseDoc(text) }

        val folded = turns.filter { it.number >= input.firstShownTurn }
        val doc = SnapshotValidator.sanitize(
            answer.value, caps, firstTurn = 1, lastTurn = lastTurn,
            fallbackLines = folded.associate { it.number to fallbackLine(it) },
        )
        val turnIds = (if (rebuild) unreadTurns?.ids.orEmpty() else previous!!.turns) + idsOf(turns)
        val snapshot = ContextSnapshot(
            conversationId = conversationId,
            customerId = customerId,
            replyId = replyId,
            userMessageId = turns.last().userMessageId,
            turn = lastTurn,
            basedOn = previous?.replyId,
            foldsFromTurn = input.firstShownTurn,
            rebuiltAtTurn = if (rebuild) lastTurn else previous!!.rebuiltAtTurn,
            foldsSinceRebuild = if (rebuild) 0 else previous!!.foldsSinceRebuild + 1,
            turns = turnIds.filterKeys { it > lastTurn - MOST_TURNS_NAMED },
            authors = (if (rebuild) unreadTurns?.authors.orEmpty() else previous!!.authors) + turns.flatMap { turn -> turn.messages.map { it.customerId } },
            doc = doc,
            tokensEstimate = SnapshotTrimmer.tokensOf(doc),
            vendor = answer.vendor.name,
            model = answer.model,
        )
        snapshots.put(snapshot)
        if (!conversations.markContextSnapshot(conversationId, replyId)) {
            // The conversation was deleted while the fold ran.
            runCatching { snapshots.delete(conversationId, replyId) }
            return FoldStatus.GONE
        }

        Metrics.observe("snapshot_tokens", snapshot.tokensEstimate.toDouble(), "kind" to if (rebuild) "rebuild" else "fold")
        costOf(answer)?.let { Metrics.observe("snapshot_cost_usd", it, "kind" to if (rebuild) "rebuild" else "fold") }
        logger.info(
            "Context snapshot of {} at turn {} ({}, turns {}–{}, ~{} tokens, {}/{}, {} ms)",
            conversationId, lastTurn, if (rebuild) "rebuild" else "fold", input.firstShownTurn, lastTurn,
            snapshot.tokensEstimate, answer.vendor, answer.model, java.time.Duration.between(startedAt, Instant.now()).toMillis()
        )
        if (logContent) logger.info("Context snapshot of {} at turn {}:\n{}", conversationId, lastTurn, SnapshotRenderer.render(doc, lastTurn, lastTurn + 1))
        return FoldStatus.OK
    }

    /** Turns of a branch whose content wasn't read: how many, and the ids and authors of the newest [MOST_TURNS_NAMED]. */
    private class CountedTurns(val count: Int, val ids: Map<Int, TurnIds>, val authors: Set<String>)

    private suspend fun countedTurns(conversationId: String, replyId: String, customerId: String): CountedTurns =
        conversations.reads.gather(customerId, tooLarge = ConversationRefusedException::tooLarge) { room ->
            // A turn ends at its reply, the first of it that the walk meets.
            var count = 0
            val newest = mutableListOf<MessageHead>()
            walkThread(conversations, conversationId, replyId, room) { head ->
                if (head.role == MessageHead.ASSISTANT) count++
                if (count <= MOST_TURNS_NAMED) newest += head
            }
            val named = turnsOf(newest.asReversed().map { head ->
                Message(
                    messageId = head.messageId, conversationId = conversationId, role = head.role, customerId = head.author,
                    previousMessageId = head.previousMessageId, text = "", client = "", systemPrompt = "", aiConfig = emptyList(),
                )
            }, firstTurn = (count - MOST_TURNS_NAMED).coerceAtLeast(0) + 1)
            CountedTurns(count, idsOf(named), named.flatMapTo(mutableSetOf()) { turn -> turn.messages.map { it.customerId } })
        }

    private fun idsOf(turns: List<BranchTurn>): Map<Int, TurnIds> = turns.associate { it.number to TurnIds(it.userMessageId, it.reply.messageId) }

    /**
     * A fork's copies of [sourceConversationId]'s snapshots on [replyIds],
     * those whose turns were all copied, remapped onto the copies' ids, so
     * the fork's next turns pin and fold from them instead of rebuilding.
     */
    suspend fun copyForFork(
        sourceConversationId: String, forkConversationId: String, forkOwnerId: String, newIdOf: (String) -> String?, replyIds: List<String>,
    ): Int {
        var copied = 0
        for (sourceReplyId in replyIds) {
            val replyId = newIdOf(sourceReplyId) ?: continue
            val snapshot = snapshots.get(sourceConversationId, sourceReplyId) ?: continue
            val turns = snapshot.turns.mapValues { (_, ids) ->
                TurnIds(newIdOf(ids.user) ?: return@mapValues null, newIdOf(ids.reply) ?: return@mapValues null)
            }
            if (turns.values.any { it == null }) continue
            snapshots.put(
                snapshot.copy(
                    conversationId = forkConversationId,
                    customerId = forkOwnerId,
                    replyId = replyId,
                    userMessageId = newIdOf(snapshot.userMessageId) ?: snapshot.userMessageId,
                    basedOn = snapshot.basedOn?.let(newIdOf),
                    turns = turns.mapValues { it.value!! },
                    updatedAt = Instant.now().toString(),
                )
            )
            copied++
        }
        return copied
    }

    private suspend fun costOf(answer: GenerationAgentExecutor.FailoverOutcome<*>): Double? = try {
        costCalculationService.computeCostUsd(
            answer.vendor, answer.model,
            TokenUsageBreakdown(
                inputTokens = answer.inputTokens,
                outputTokens = answer.outputTokens,
                cacheReadTokens = answer.tokensReadFromCache,
            )
        )
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        null
    }

    /** The agent's document, throwing on blank or unparseable output so failover moves on. */
    internal fun parseDoc(raw: String): SnapshotDoc {
        val cleaned = raw.trim().removePrefix("```json").removePrefix("```").removeSuffix("```").trim()
        check(cleaned.isNotBlank()) { "blank context-snapshot output" }
        return try {
            json.decodeFromString(SnapshotDoc.serializer(), cleaned)
        } catch (e: Exception) {
            Metrics.count("snapshot_update_total", 1.0, "status" to "unparseable")
            throw IllegalStateException("unparseable context-snapshot output (${cleaned.length} chars): ${e.message}", e)
        }
    }

    /** A turn's line when the agent wrote none: the start of what the user asked. */
    private fun fallbackLine(turn: BranchTurn): String =
        "User asked: " + SnapshotValidator.words(turn.user?.text.orEmpty().ifBlank { "(no text)" }, FALLBACK_LINE_WORDS)

    companion object {
        private const val MAX_FOLDS_AT_ONCE = 2
        /** The turns of a branch whose ids a snapshot keeps, the newest: all of a long branch's don't fit in one row. */
        const val MOST_TURNS_NAMED = 1_000
        /** Snapshot output is JSON: keys and quotes cost about twice the rendered text. */
        const val OUTPUT_TOKENS_PER_RENDERED_TOKEN = 2
        private const val FALLBACK_LINE_WORDS = 15
        /** Past the normal fold (one model call with failover), so the reconciler only picks up work that died. */
        private const val PENDING_BACKSTOP_SECONDS = 180L
        private const val RETRY_DELAY_SECONDS = 120L
        private const val MAX_ATTEMPTS = 3
        private const val RECONCILER_INTERVAL_SECONDS = 60L
        private const val RECONCILER_BATCH_SIZE = 25
    }
}

/** The turns a fold reads, rendered for the agent, and the first turn it shows. */
internal data class FoldInput(val text: String, val firstShownTurn: Int) {
    companion object {
        /** A turn read in full: about 0.8k tokens. */
        const val USER_CHARS = 1_200
        const val REPLY_CHARS = 2_000
        /** A rebuild's older turns, shown in brief. */
        const val BRIEF_USER_CHARS = 300
        const val BRIEF_REPLY_CHARS = 500
        const val MIN_BRIEF_CHARS = 120
        /** Characters a rebuild's input stays within (about 20k tokens). */
        const val REBUILD_MAX_CHARS = 80_000

        /** The most turns a rebuild shows, the last [recent] in full and the others as short as they get. */
        fun mostShown(recent: Int): Int = recent + REBUILD_MAX_CHARS / (MIN_BRIEF_CHARS * 2)

        /** What a fold may show of [message]: a long branch's messages are all held while its fold runs. */
        fun shown(message: Message): Message = message.copy(
            text = message.text.trim().take(REPLY_CHARS * 2),
            systemPrompt = "", activityJson = null, toolCallsJson = null, toolResultsJson = message.toolResultsJson?.let { "" },
            webSourcesJson = message.webSourcesJson?.let { raw -> sourcesOf(raw).takeIf { it.isNotEmpty() }?.let { JsonArray(it).toString() } },
        )

        /**
         * A fold shows every turn in full. A rebuild shows the last [recent]
         * in full and the older ones in brief, shorter the more there are;
         * when even the shortest don't fit, or [turns] begin after
         * [firstTurn], the first turn shown says that older ones are left out.
         */
        fun render(turns: List<BranchTurn>, rebuild: Boolean, recent: Int, firstTurn: Int = turns.first().number): FoldInput {
            if (!rebuild) return FoldInput(turns.joinToString("\n\n") { renderTurn(it, USER_CHARS, REPLY_CHARS) }, turns.first().number)
            val full = turns.takeLast(recent)
            val older = turns.dropLast(recent)
            val fullText = full.map { renderTurn(it, USER_CHARS, REPLY_CHARS) }
            val room = REBUILD_MAX_CHARS - fullText.sumOf { it.length }
            val perTurn = (room / maxOf(1, older.size)).coerceIn(MIN_BRIEF_CHARS * 2, BRIEF_USER_CHARS + BRIEF_REPLY_CHARS)
            val shown = older.takeLast(maxOf(0, room / perTurn))
            val userChars = perTurn * BRIEF_USER_CHARS / (BRIEF_USER_CHARS + BRIEF_REPLY_CHARS)
            val olderText = shown.map { renderTurn(it, userChars, perTurn - userChars) }
            val first = (shown.firstOrNull() ?: full.first()).number
            val leftOut = if (first > firstTurn) {
                listOf("(Turns $firstTurn–${first - 1} are not shown: keep what the previous snapshot says about them.)")
            } else emptyList()
            return FoldInput((leftOut + olderText + fullText).joinToString("\n\n"), first)
        }

        private fun renderTurn(turn: BranchTurn, userChars: Int, replyChars: Int): String = buildString {
            appendLine("T${turn.number}")
            turn.messages.filter { it.role == "user" }.forEach { user ->
                if (user.text.isNotBlank()) appendLine("User: ${cut(user.text, userChars)}")
                val attached = user.attachments.joinToString(", ") { a ->
                    val kind = when {
                        isPdfAttachmentMediaType(a.mediaType) -> "PDF"
                        isImageAttachmentMediaType(a.mediaType) -> "image"
                        else -> a.mediaType
                    }
                    "${a.filename ?: a.attachmentId} ($kind, id ${a.attachmentId})"
                }
                if (attached.isNotEmpty()) appendLine("Attached: $attached")
                if (user.toolResultsJson != null) appendLine("(tool results returned)")
            }
            val reply = turn.reply
            appendLine("Assistant: ${cut(reply.text.ifBlank { "(no text)" }, replyChars)}")
            replySources(reply).takeIf { it.isNotEmpty() }?.let { appendLine("Sources: $it") }
            reply.attachments.takeIf { it.isNotEmpty() }?.let { files ->
                appendLine("Files produced: " + files.joinToString(", ") { it.filename ?: it.attachmentId })
            }
        }.trimEnd()

        /**
         * The sources the reply cited, from its stored citations ([n] title — url). A
         * snapshot is pinned for whoever continues the branch, so a knowledge or
         * attachment source is named by its kind only.
         */
        private fun replySources(reply: Message): String {
            return sourcesOf(reply.webSourcesJson ?: return "").joinToString(" · ") { source ->
                fun field(name: String) = (source[name] as? JsonPrimitive)?.content
                val number = field("index")?.let { "[$it] " }.orEmpty()
                val origin = field("origin")
                if (SourceRedaction.isPrivateOrigin(origin)) return@joinToString "$number(${PRIVATE_SOURCE_KINDS[origin]})"
                val url = field("url")?.let { " — $it" }.orEmpty()
                "$number${field("title").orEmpty()}$url"
            }
        }

        /** The sources of a reply that a fold names, and what it names of them. */
        private fun sourcesOf(raw: String): List<JsonObject> =
            (runCatching { Json.parseToJsonElement(raw) as? JsonArray }.getOrNull() ?: JsonArray(emptyList()))
                .mapNotNull { it as? JsonObject }.take(MAX_SOURCES_PER_TURN).map { source -> JsonObject(source.filterKeys { it in SOURCE_FIELDS }) }

        private const val MAX_SOURCES_PER_TURN = 12
        private val SOURCE_FIELDS = setOf("index", "origin", "title", "url")

        private val PRIVATE_SOURCE_KINDS = mapOf("knowledge" to "knowledge base", "attachment" to "attachment")

        private fun cut(text: String, max: Int): String {
            val clean = text.trim()
            return if (clean.length <= max) clean else clean.take(max).trimEnd() + " […]"
        }
    }
}
