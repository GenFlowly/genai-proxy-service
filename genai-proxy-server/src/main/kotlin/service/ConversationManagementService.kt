package com.genflowly.service

import com.genflowly.DynamoDBConstants.ARCHIVED_AT_KEY
import com.genflowly.config.ClientRateLimiter
import com.genflowly.config.ConversationReads
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.ProjectMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
import com.genflowly.di.AppScope
import com.genflowly.models.Conversation
import com.genflowly.models.RequestType
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.api.ConversationSummary
import com.genflowly.models.api.ForkConversationResponse
import com.genflowly.models.api.GetCustomerConversationsResponse
import com.genflowly.models.api.GetPinnedConversationsResponse
import com.genflowly.models.Message
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MessageHead
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.RecentMessage
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.chatOrder
import com.genflowly.utils.SharedMessageView
import com.genflowly.utils.redactedForLog
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.slf4j.LoggerFactory
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class ConversationForbiddenException(
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
) : SecurityException(serverMessage.text(params)), HasServerMessage

/**
 * Conversation lifecycle administration: titles (manual and AI-generated),
 * archiving, paginated listing and sharing. The conversational content itself
 * (history, messages, role resolution) lives in ConversationService.
 */
class ConversationManagementService(
    private val conversationService: ConversationService,
    private val conversationRepository: ConversationRepository,
    private val shareRepository: ShareRepository,
    private val projectRepository: ProjectRepository,
    private val sharedUsersResolver: SharedUsersResolver,
    private val agentResolutionService: AgentResolutionService,
    private val generationAgentExecutor: GenerationAgentExecutor,
    private val contentDeletionService: ContentDeletionService,
    private val appScope: AppScope,
    private val blockService: BlockService,
    private val contentFilter: ContentFilter,
    /** Copies the source's context snapshots onto a fork's messages. */
    private val contextSnapshots: ContextSnapshotService? = null,
    /** What a fork may take of this instance and of the table ([com.genflowly.config.ConversationLimits]). */
    private val reads: ConversationReads = ConversationReads(),
) {
    /** What each customer may still copy into forks this hour, in KiB, on this instance. */
    private val forkQuota = (reads.limits.forkBytesPerHour / 1024).let { perHour ->
        ClientRateLimiter(perMinute = (perHour / 60).toInt().coerceAtLeast(1), burst = perHour.toDouble())
    }

    /** Takes [bytes] of the quota, or refuses with the time until a fork of [wanted] may go. */
    private fun spendForkQuota(customerId: String, bytes: Long, wanted: Long = bytes) {
        if (forkQuota.tryAcquire(customerId, bytes / 1024.0) != null) throw ConversationRefusedException.forkLimit(forkQuota.secondsUntil(customerId, wanted / 1024.0))
    }

    private fun returnForkQuota(customerId: String, bytes: Long) = forkQuota.giveBack(customerId, bytes / 1024.0)

    private val logger = LoggerFactory.getLogger("ConversationManagementService")

    /**
     * Title generations currently running, keyed by conversationId, so the
     * server-side kickoff (GenerationOrchestrator, fired the moment a new
     * conversation is created) and the clients' POST /conversation/title
     * dedupe into a single generation. In-memory is sufficient: deployment is
     * single-instance, and a lost entry only costs one extra generation.
     */
    private val inFlightTitles = ConcurrentHashMap<String, InFlightTitle>()

    /** A running title generation and the customer whose request started it. */
    private class InFlightTitle(val customerId: String, val title: Deferred<String?>)

    /**
     * Start title generation in the background (fire-and-forget) unless one
     * is already running for this conversation. Never throws: the generation
     * body catches everything and resolves to null on failure.
     */
    fun launchTitleGenerationAsync(
        conversationId: String,
        customerId: String,
        prompt: String,
        instructionName: String? = null
    ): Deferred<String?> {
        inFlightTitles[conversationId]?.let { return it.title }
        // LAZY so the deferred can't complete (and self-deregister) before it
        // has been registered in the map.
        val deferred = appScope.async(start = CoroutineStart.LAZY) {
            generateAndStoreTitle(conversationId, customerId, prompt, instructionName)
        }
        val entry = InFlightTitle(customerId, deferred)
        val existing = inFlightTitles.putIfAbsent(conversationId, entry)
        if (existing != null) {
            deferred.cancel()
            return existing.title
        }
        deferred.invokeOnCompletion { inFlightTitles.remove(conversationId, entry) }
        deferred.start()
        return deferred
    }

    /**
     * Idempotent title fetch for POST /conversation/title: awaits the
     * in-flight generation the orchestrator kicked off (the common case for
     * new UI conversations), else returns the stored title, else generates
     * now (old clients, restart mid-generation). Checked in that order — an
     * in-flight job that completes between checks lands in the stored read.
     *
     * Only for a caller who may read the conversation (owner, direct share or
     * PUBLIC, as GET /chat checks); anyone else, like an id with no
     * conversation, gets ConversationAccessDeniedException. The customer whose
     * request started the in-flight job skips that read: that request created
     * the conversation or passed this check, and a just-created conversation's
     * row can still be missing from the id index the check reads.
     */
    suspend fun createConversationTitle(
        conversationId: String,
        customerId: String,
        prompt: String,
        instructionName: String? = null
    ): String? {
        val inFlight = inFlightTitles[conversationId]
        if (inFlight?.customerId != customerId) {
            conversationService.getConversationRole(conversationId, customerId)
                ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)
        }
        inFlight?.let {
            return withTimeoutOrNull(TITLE_AWAIT_TIMEOUT_MS) { it.title.await() }
        }
        // Title lives on the OWNER's row (the caller may be a shared editor)
        conversationRepository.getConversationById(conversationId, customerId)?.let { owner ->
            if (owner.deleted) throw ConversationRefusedException.deleted()
            conversationRepository.getConversationTitle(conversationId, owner.customerId)
                ?.takeIf { it.isNotBlank() }
                ?.let { return it }
        }
        return withTimeoutOrNull(TITLE_AWAIT_TIMEOUT_MS) {
            launchTitleGenerationAsync(conversationId, customerId, prompt, instructionName).await()
        }
    }

    /**
     * Uses AI (via the retrieval-server) to generate and store a short title
     * for the conversation based on the first prompt and instruction name.
     * The prompt template and model come from the CONVERSATION_TITLE agent
     * (the published RequestAgentMap graph). Returns the title the
     * conversation has then (one it was given meanwhile stands), or null when
     * generation failed or produced nothing usable, or it was deleted.
     */
    private suspend fun generateAndStoreTitle(
        conversationId: String,
        customerId: String,
        prompt: String,
        instructionName: String? = null
    ): String? {
        return try {
            val agent = agentResolutionService.resolve(RequestType.CONVERSATION_TITLE, customerId)
            val result = generationAgentExecutor.executeWithCustomerKey(
                agent = agent,
                // "content" feeds the merged Title Creator agent; the legacy
                // keys keep pre-merge published templates rendering (extra
                // variables are no-ops in the renderer).
                variables = mapOf(
                    "content" to "Starting a conversation with ${instructionName ?: "no specific instruction"}. First message: $prompt",
                    "instructionName" to (instructionName ?: "no specific instruction"),
                    "prompt" to prompt
                ),
                customerId = customerId,
                conversationId = "title-generation"
            )

            // Strip any surrounding quotes the LLM may include (e.g. "My Title" -> My Title)
            val title = result.text.trim().removePrefix("\"").removeSuffix("\"").trim().take(200)
            if (title.isNotBlank()) {
                updateConversationTitle(conversationId, customerId, title)
                    ?.also { logger.info("Conversation $conversationId is titled (${it.length} chars)") }
            } else {
                null
            }
        } catch (e: Exception) {
            logger.warn("Failed to generate conversation title for $conversationId: ${e.message}")
            null
        }
    }

    /** Stores a generated [title] for a conversation without one; returns the title it has then ([ConversationRepository.updateConversationTitle]). */
    suspend fun updateConversationTitle(
        conversationId: String,
        customerId: String,
        title: String
    ): String? {
        // Title update must be authorized by role, then persisted against the true owner
        // (the underlying row is keyed by owner customerId).
        requireEditOrOwner(conversationId, customerId, ConversationMessage.CONVERSATION_RENAME_FORBIDDEN)
        val owner = conversationRepository.getConversationById(conversationId, customerId) ?: return null
        return conversationRepository.updateConversationTitle(conversationId, owner.customerId, title)
    }

    enum class DeleteResult {
        /** The owner deleted it, for everyone. */
        DELETED,
        /** Someone it was shared with removed it from their own history; the owner keeps it. */
        LEFT_SHARE
    }

    /**
     * The owner's delete is permanent and reaches everywhere the conversation
     * is stored (see [ContentDeletionService]); anyone it was shared with only
     * removes their own access. Throws [SecurityException] when the caller
     * has no access.
     */
    suspend fun deleteConversation(
        conversationId: String,
        customerId: String
    ): DeleteResult {
        if (isOwner(conversationId, customerId)) {
            val attributes = conversationRepository.getConversationAttributes(conversationId, customerId)
            deleteOwned(customerId, conversationId, attributes?.space, attributes?.parentConversationId)
            return DeleteResult.DELETED
        }
        conversationService.getConversationRole(conversationId, customerId)
            ?: throw forbidden(ConversationMessage.CONVERSATION_DELETE_FORBIDDEN, customerId, conversationId)
        shareRepository.unshareConversationWithCustomer(conversationId, customerId)
        return DeleteResult.LEFT_SHARE
    }

    /** Deletes the conversation [conversationId], which the caller knows to be [customerId]'s. */
    private suspend fun deleteOwned(customerId: String, conversationId: String, space: Space?, parentId: String?) {
        // A build conversation's row stays as its tombstone, so every Mac's next pull drops it too.
        if (space == Space.BUILD) conversationRepository.tombstoneBuildConversation(customerId, conversationId, Instant.now().toString())
        contentDeletionService.requestConversationDeletion(customerId, conversationId, parentId)
    }

    /**
     * Pinning is owner-only and writes to the caller's own row: pin state is
     * per-customer, and the pinned list is queried on the caller's partition,
     * so pinning on behalf of the owner (as edit-shared actions do) would be
     * both a privacy leak and invisible to the caller.
     */
    suspend fun pinConversation(
        conversationId: String,
        customerId: String
    ) {
        requireOwner(conversationId, customerId, ConversationMessage.CONVERSATION_PIN_FORBIDDEN)
        conversationRepository.pinConversation(conversationId, customerId)
    }

    suspend fun unpinConversation(
        conversationId: String,
        customerId: String
    ) {
        requireOwner(conversationId, customerId, ConversationMessage.CONVERSATION_UNPIN_FORBIDDEN)
        conversationRepository.unpinConversation(conversationId, customerId)
    }

    /**
     * Puts the conversation into one of the caller's projects (replacing any
     * previous assignment — this is also the move-between-projects path).
     * Owner-only for the same reason as pinning: the assignment is written to
     * the caller's own row and surfaces in the caller's own history sidebar.
     * The project must be in the conversation's space.
     */
    suspend fun assignConversationToProject(
        conversationId: String,
        customerId: String,
        projectId: String
    ) {
        requireOwner(conversationId, customerId, ConversationMessage.CONVERSATION_ASSIGN_PROJECT_FORBIDDEN)
        val project = projectRepository.getProject(customerId, projectId)
            ?: throw ProjectNotFoundException()
        val conversationSpace = conversationRepository.getConversationAttributes(conversationId, customerId)?.space
            ?: Space.CHAT
        requireInput(project.space == conversationSpace, ProjectMessage.PROJECT_NOT_IN_CONVERSATION_SPACE)
        conversationRepository.setConversationProject(conversationId, customerId, projectId)
    }

    suspend fun unassignConversationFromProject(
        conversationId: String,
        customerId: String
    ) {
        requireOwner(conversationId, customerId, ConversationMessage.CONVERSATION_UNASSIGN_PROJECT_FORBIDDEN)
        conversationRepository.removeConversationProject(conversationId, customerId)
    }

    /**
     * Forks [conversationId] at [forkAtMessageId]: creates a brand-new
     * conversation owned by the caller, titled "Forked <source title>",
     * containing a copy of every message up to and including the fork point —
     * nothing after it. The parent id is recorded on the new row so the
     * sidebar can draw the fork tree, and a fork can itself be forked. The
     * fork is in the source's space.
     *
     * Any read access (owner, direct share, PUBLIC) suffices — a fork only
     * duplicates content the caller can already see, into the caller's own
     * account: a message the caller wrote is copied whole, anyone else's as
     * the shared view shows it ([SharedMessageView.forkCopy]). Pin state and
     * project grouping are per-customer, so they are inherited only when the
     * caller owns the source.
     */
    suspend fun forkConversation(
        conversationId: String,
        forkAtMessageId: String,
        callerCustomerId: String,
    ): ForkConversationResponse {
        val role = conversationService.getConversationRole(conversationId, callerCustomerId)
            ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)
        val source = conversationRepository.getConversationById(conversationId, callerCustomerId)
            ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND)
        if (source.deleted) throw ConversationRefusedException.deleted()
        val attributes = conversationRepository.getConversationAttributes(conversationId, source.customerId)

        val content = contentToFork(source, forkAtMessageId, callerCustomerId)
        val toCopy = content.messageIds

        val isOwner = role == ShareRole.OWNER
        val fork = Conversation(
            customerId = callerCustomerId,
            client = source.client,
            projectId = if (isOwner) attributes?.projectId else null,
            space = source.space
        )
        val title = "Forked ${attributes?.title?.trim().takeUnless { it.isNullOrBlank() } ?: "conversation"}"
            .take(200)
        val pinnedAt = if (isOwner && attributes?.pinnedAt != null) Instant.now().toString() else null
        // Fresh message ids, each made from the fork's and its source's, so vector-index keys and future stream writes can
        // never collide with the source's; previousMessageId chains are
        // remapped onto the new ids. Author customerId is kept as-is so a
        // forked shared conversation still attributes turns correctly. Each
        // copy remembers its source message: knowledge search leaves out both
        // when the exchange is already in the prompt.
        val copied = toCopy.toHashSet()
        fun newIdOf(messageId: String): String? =
            if (messageId in copied) UUID.nameUUIDFromBytes("${fork.conversationId}:$messageId".toByteArray()).toString() else null
        suspend fun parentOf(message: Message): String? {
            val named = message.previousMessageId?.takeIf { it.isNotBlank() } ?: return null
            return newIdOf(named) ?: conversationRepository.getParentBefore(conversationId, MessageHead.of(message, usageOf = "")) { newIdOf(it.messageId) != null }?.let { newIdOf(it.messageId) }
        }
        val withinReach = snapshotReach(content.batches)
        val snapshotReplies = mutableListOf<String>()
        val now = copying(content, fork, parentId = conversationId) {
            val createdAt = conversationRepository.createForkedConversation(
                conversation = fork,
                title = title,
                pinnedAt = pinnedAt,
                parentConversationId = conversationId,
                newest = toCopy.takeLast(RecentMessage.KEPT).mapNotNull(::newIdOf),
            )
            for ((batch, ids) in content.batches.flatMap { batch -> batch.readable().map { batch to it } }) {
                val byId = conversationRepository.getMessages(conversationId, ids).associateBy { it.messageId }
                // One that is gone was deleted since it was listed: a copy without it would be another chat, and the next try lists what there is.
                val found = ids.map { byId[it] ?: throw ConversationRefusedException.busy(FORK_RETRY_SECONDS) }
                batch.isWritten = true
                conversationRepository.createCopies(callerCustomerId, found.map { message ->
                    val visible = if (message.customerId == callerCustomerId) message else SharedMessageView.forkCopy(message)
                    val hasSnapshot = message.contextSnapshot && message.messageId in withinReach
                    if (hasSnapshot) snapshotReplies += message.messageId
                    visible.copy(
                        messageId = newIdOf(message.messageId)!!,
                        conversationId = fork.conversationId,
                        previousMessageId = parentOf(message) ?: "",
                        forkedFromMessageId = message.messageId,
                        contextSnapshot = hasSnapshot,
                    )
                })
            }
            // The copies are stored without a look at the fork's row. A deletion that comes after this one finds them all.
            if (conversationRepository.getConversationRow(callerCustomerId, fork.conversationId)?.containsKey(ARCHIVED_AT_KEY) != false) {
                conversationRepository.deleteCopies(fork.conversationId, toCopy.mapNotNull(::newIdOf))
                throw ConversationRefusedException.deleted()
            }
            conversationRepository.recordBuildMessages(callerCustomerId, fork.conversationId, toCopy.mapNotNull(::newIdOf))
            createdAt
        }
        // Best effort: a fork without its snapshots rebuilds them from the
        // transcript at its next fold, and pins nothing until then.
        contextSnapshots?.let { service ->
            runCatching { service.copyForFork(conversationId, fork.conversationId, callerCustomerId, ::newIdOf, snapshotReplies) }
                .onSuccess { copied -> if (copied > 0) logger.info("Copied $copied context snapshot(s) into fork ${fork.conversationId}") }
                .onFailure { logger.warn("Could not copy the context snapshots of $conversationId into fork ${fork.conversationId}: ${it.message}") }
        }
        // The app opens the fork as soon as it is answered.
        conversationRepository.awaitListed(fork.conversationId, toCopy.size)
        logger.info(
            "Forked conversation $conversationId at $forkAtMessageId into ${fork.conversationId} " +
                "(${toCopy.size} messages) for $callerCustomerId"
        )

        return ForkConversationResponse(
            conversationId = fork.conversationId,
            title = title,
            parentConversationId = conversationId,
            projectId = fork.projectId,
            pinnedAt = pinnedAt,
            createdAt = now,
            updatedAt = now,
            space = fork.space
        )
    }

    /** What a fork copies, and what keeping the list of it takes while it is copied. */
    private class ForkContent(val messageIds: List<String>, val batches: List<ForkBatch>, val listBytes: Long) {
        /** What a copy that fails now gives back to the quota: the batches it didn't write, but for what measuring them all counts. */
        fun unspent(): Long = (batches.filterNot { it.isWritten }.sumOf { it.bytes } - batches.sumOf { it.measured }).coerceAtLeast(0)
    }

    /**
     * The messages of [source] up to [forkAtMessageId], in the order the history endpoint renders, so "everything above the fork point"
     * matches what the user saw. Anyone with the link can fork, into storage and an index that aren't theirs alone, so an hour's copies
     * together stay within the customer's quota ([takeForForking]).
     */
    private suspend fun contentToFork(source: Conversation, forkAtMessageId: String, customerId: String): ForkContent = reads.leased(customerId) {
        spendForkQuota(customerId, FORK_ATTEMPT_BYTES)
        suspend fun headsOf(ids: List<String>) = conversationRepository.getMessageHeads(source.conversationId, ids, usageOf = "")
        val last = headsOf(listOf(forkAtMessageId)).firstOrNull()
        requireInput(last != null, ConversationMessage.CONVERSATION_MESSAGE_NOT_FOUND, "messageId" to forkAtMessageId, "conversationId" to source.conversationId)
        val messageIds = try {
            val recent = conversationRepository.getConversationHead(source.customerId, source.conversationId).recentMessageIds
            reads.gather(customerId, tooLarge = ConversationRefusedException::forkTooLarge) { room ->
                val places = mutableListOf<Place>()
                conversationRepository.messageHeadPages(source.conversationId, to = last!!.sequence).collect { page ->
                    room.take(page.heads.size * COPY_HEAP_BYTES)
                    page.heads.mapTo(places, ::Place)
                }
                val listed = places.mapTo(HashSet()) { it.messageId }
                (recent + forkAtMessageId).distinct().filter { it !in listed }.ifEmpty { null }?.let { late -> headsOf(late).mapTo(places, ::Place) }
                places.sortWith(Place.ORDER)
                places.subList(0, places.indexOfFirst { it.messageId == forkAtMessageId } + 1).map { it.messageId }
            }
        } catch (e: ConversationRefusedException) {
            // Waiting for room costs nothing; reading all there is room for does.
            if (e.serverMessage == GeneralMessage.SERVER_BUSY) returnForkQuota(customerId, FORK_ATTEMPT_BYTES)
            throw e
        }
        ForkContent(messageIds, takeForForking(customerId, source.conversationId, messageIds), messageIds.size * COPY_HEAP_BYTES)
    }

    /** Where a message stands in its conversation. */
    private class Place(val messageId: String, val sequence: Int, val createdAt: String?) {
        constructor(head: MessageHead) : this(head.messageId, head.sequence, head.createdAt)

        companion object {
            val ORDER: Comparator<Place> = chatOrder({ it.sequence }, { it.createdAt }, { it.messageId })
        }
    }

    /** Up to [FORK_BATCH_MESSAGES] messages of a fork, in its order, and what they take in the table. */
    private class ForkBatch(val messageIds: List<String>, val bytes: Long) {
        /** What reading the size of it counts for in the quota. */
        val measured = bytes / COPIES_PER_READ
        /** From before its first write on: a write that fails may have stored its messages all the same. */
        var isWritten = false
        /** What is read and written at once: no more than [FORK_BATCH_BYTES]. */
        fun readable(): List<List<String>> = if (bytes <= FORK_BATCH_BYTES) listOf(messageIds) else messageIds.chunked(FORK_LARGE_MESSAGES)
    }

    /**
     * Takes from the customer's quota what copies of [messageIds] store, or refuses them for now; answers the batches they are copied in. A
     * fork larger than an hour's quota takes all of a full one, so none is ever too large, only too soon after others. Only those
     * messages are measured, and until the copies may go, measuring counts too, for a [COPIES_PER_READ]th of the bytes, so tries that are
     * refused end as well; when they may, only they count.
     */
    private suspend fun takeForForking(customerId: String, conversationId: String, messageIds: List<String>): List<ForkBatch> {
        val batches = mutableListOf<ForkBatch>()
        // A full quota less what rounding may have cost it.
        val whole = reads.limits.forkBytesPerHour - 1024
        var bytes = 0L
        var isTaken = false
        fun take() {
            val spent = FORK_ATTEMPT_BYTES + batches.sumOf { it.measured }
            val wanted = (bytes + FORK_ATTEMPT_BYTES).coerceAtMost(whole)
            returnForkQuota(customerId, spent)
            try {
                spendForkQuota(customerId, wanted)
            } catch (e: ConversationRefusedException) {
                spendForkQuota(customerId, spent, wanted)
                throw ConversationRefusedException.forkLimit(forkQuota.secondsUntil(customerId, wanted / 1024.0))
            }
            isTaken = true
        }
        for (ids in messageIds.chunked(FORK_BATCH_MESSAGES)) {
            val stored = maxOf(conversationRepository.getStoredBytes(conversationId, ids), ids.size * MIN_FORK_BYTES_PER_MESSAGE)
            val batch = ForkBatch(ids, stored)
            bytes += stored
            if (!isTaken) spendForkQuota(customerId, batch.measured, wanted = (bytes + FORK_ATTEMPT_BYTES).coerceAtMost(whole))
            batches += batch
            if (!isTaken && bytes + FORK_ATTEMPT_BYTES >= whole) take()
        }
        if (!isTaken) take()
        return batches
    }

    /** The newest messages of [batches], back to [SNAPSHOT_REACH_BYTES]: a snapshot further back is never pinned, since no model reads as much after it. */
    private fun snapshotReach(batches: List<ForkBatch>): Set<String> {
        var bytes = 0L
        return batches.asReversed().takeWhile { batch -> (bytes < SNAPSHOT_REACH_BYTES).also { bytes += batch.bytes } }.flatMapTo(mutableSetOf()) { it.messageIds }
    }

    /**
     * Runs [copy], which creates the [fork] of [parentId] and copies [content] into it, with room held for the batch it reads and the
     * list of what it copies before anything exists. A copy that fails leaves no half-made conversation, and only what it didn't write goes
     * back to the quota ([ForkContent.unspent]), so tries that fail end too. The fork is deleted without asking whose it is: the index that
     * would say so may not list it yet.
     */
    private suspend fun <T> copying(content: ForkContent, fork: Conversation, parentId: String, copy: suspend () -> T): T {
        var begun = false
        var done = false
        try {
            return reads.leased(fork.customerId) {
                reads.current()?.add(ConversationReads.PAGE_HEAP_BYTES + content.listBytes)
                begun = true
                copy()
            }.also { done = true }
        } finally {
            if (!done) withContext(NonCancellable) {
                returnForkQuota(fork.customerId, content.unspent())
                if (begun) try {
                    deleteOwned(fork.customerId, fork.conversationId, fork.space, parentId)
                } catch (e: Exception) {
                    logger.error("Could not delete the unfinished fork ${fork.conversationId}", e.redactedForLog())
                }
            }
        }
    }

    suspend fun getPinnedConversations(
        customerId: String,
        pageSize: Int = 50,
        exclusiveStartKey: String? = null,
        space: Space = Space.CHAT
    ): GetPinnedConversationsResponse {
        val page = conversationRepository.getPinnedConversationsByCustomer(customerId, pageSize, exclusiveStartKey, space)
        return page.copy(conversations = enrichWithProjectNames(page.conversations, customerId))
    }

    suspend fun getCustomerConversationsPaginated(
        customerId: String,
        pageSize: Int = 10,
        exclusiveStartKey: String? = null,
        space: Space = Space.CHAT
    ): GetCustomerConversationsResponse {
        val page = conversationRepository.getConversationsByCustomerPaginated(customerId, pageSize, exclusiveStartKey, space)
        return page.copy(conversations = enrichWithProjectNames(page.conversations, customerId))
    }

    /**
     * One page of the project's conversations via the sparse projectIndex —
     * the ONLY sanctioned read path for "conversations in project X" (never
     * filter-after-read on the customer partition). No projectName
     * enrichment: the caller is rendering inside the project it asked about.
     * A project is in one space, so its conversations need no filter; asking
     * for it from the other space is refused (PROJECT_NOT_IN_CONVERSATION_SPACE).
     */
    suspend fun getProjectConversations(
        customerId: String,
        projectId: String,
        pageSize: Int = 50,
        exclusiveStartKey: String? = null,
        space: Space = Space.CHAT
    ): GetCustomerConversationsResponse {
        projectRepository.getProject(customerId, projectId)?.let { project ->
            requireInput(project.space == space, ProjectMessage.PROJECT_NOT_IN_CONVERSATION_SPACE)
        }
        return conversationRepository.getConversationsByProject(customerId, projectId, pageSize, exclusiveStartKey)
    }

    /**
     * Resolves projectName at read time (names are never denormalized onto
     * conversations, so a rename is immediately visible). One partition Query,
     * and only when the page references a project at all. A dangling projectId
     * resolves to projectName = null — the client falls back to showing the id.
     */
    private suspend fun enrichWithProjectNames(
        summaries: List<ConversationSummary>,
        customerId: String
    ): List<ConversationSummary> {
        if (summaries.none { it.projectId != null }) return summaries
        val namesById = projectRepository.getProjects(customerId).associate { it.projectId to it.name }
        return summaries.map { summary ->
            if (summary.projectId == null) summary
            else summary.copy(projectName = namesById[summary.projectId])
        }
    }

    // ─── Sharing ──────────────────────────────────────────────────────────────

    /**
     * Shares [conversationId] with [targetCustomerId] (a person, or PUBLIC for
     * the link) as [role], as [SharePolicy] allows [sharedByCustomerId]: the
     * owner, or a collaborator adding people as VIEW. A person not shared
     * with yet must be one the sharer may name ([SharedUsersResolver.mayShareWith]);
     * anyone else is refused as a block is (UserBlockedException), so the
     * answer doesn't tell an unknown id, a hidden profile and a block apart.
     */
    suspend fun shareConversation(
        conversationId: String,
        targetCustomerId: String,
        sharedByCustomerId: String,
        role: ShareRole
    ) {
        SharePolicy.requireGrantable(role)
        val owner = conversationRepository.getConversationById(conversationId, sharedByCustomerId)
            ?: throw forbidden(ConversationMessage.CONVERSATION_SHARE_FORBIDDEN, sharedByCustomerId, conversationId)
        val isOwner = owner.customerId == sharedByCustomerId
        if (!isOwner && !isCollaborator(conversationId, sharedByCustomerId)) {
            throw forbidden(ConversationMessage.CONVERSATION_SHARE_FORBIDDEN, sharedByCustomerId, conversationId)
        }
        if (conversationRepository.isConversationArchived(conversationId, owner.customerId)) {
            throw ConversationArchivedException()
        }
        blockService.ensureNotBlocked(sharedByCustomerId, targetCustomerId)
        blockService.ensureNotBlocked(owner.customerId, targetCustomerId)
        val existing = shareRepository.getConversationShareRow(conversationId, targetCustomerId)
        when (SharePolicy.grant(sharedByCustomerId, isOwner, targetCustomerId, role, existing)) {
            SharePolicy.Grant.UNCHANGED -> return
            SharePolicy.Grant.REFUSED -> throw forbidden(ConversationMessage.CONVERSATION_SHARE_FORBIDDEN, sharedByCustomerId, conversationId)
            SharePolicy.Grant.WRITE -> Unit
        }
        if (existing == null) {
            if (!sharedUsersResolver.mayShareWith(sharedByCustomerId, targetCustomerId)) throw UserBlockedException()
            ensureConversationIsShareable(conversationId, owner.customerId)
        }
        shareRepository.shareConversationWithCustomer(conversationId, targetCustomerId, sharedByCustomerId, role)
    }

    private suspend fun ensureConversationIsShareable(conversationId: String, ownerId: String) {
        val title = conversationRepository.getConversationTitle(conversationId, ownerId).orEmpty()
        var allowed = contentFilter.isAllowed(title)
        if (allowed) conversationRepository.forEachText(conversationId, customerId = ownerId) { if (allowed) allowed = contentFilter.isAllowed(it) }
        if (!allowed) {
            logger.warn("Refused to share conversation {}: it breaks the content rules", conversationId)
            throw ContentBlockedException(ModerationMessage.CONTENT_BLOCKED)
        }
    }

    /** Takes [targetCustomerId] off [conversationId], as [SharePolicy.mayRevoke] allows [sharedByCustomerId]. */
    suspend fun unshareConversation(
        conversationId: String,
        targetCustomerId: String,
        sharedByCustomerId: String
    ) {
        val isOwner = isOwner(conversationId, sharedByCustomerId)
        val isCollaborator = !isOwner && isCollaborator(conversationId, sharedByCustomerId)
        val existing = if (isCollaborator) shareRepository.getConversationShareRow(conversationId, targetCustomerId) else null
        if (!SharePolicy.mayRevoke(sharedByCustomerId, isOwner, isCollaborator, targetCustomerId, existing)) {
            throw forbidden(ConversationMessage.CONVERSATION_UNSHARE_FORBIDDEN, sharedByCustomerId, conversationId)
        }
        shareRepository.unshareConversationWithCustomer(conversationId, targetCustomerId)
    }

    /** Who [conversationId] is shared with: everyone for its owner, for an editor the people [SharedUsersResolver] lets them see. */
    suspend fun getSharedUsersForConversation(
        conversationId: String,
        callerCustomerId: String
    ): List<com.genflowly.models.CustomerProfile> {
        requireEditOrOwner(conversationId, callerCustomerId, ConversationMessage.CONVERSATION_LIST_SHARES_FORBIDDEN)
        return if (isOwner(conversationId, callerCustomerId)) sharedUsersResolver.getUsersWithSharedConversation(conversationId)
        else sharedUsersResolver.getUsersWithSharedConversationFor(callerCustomerId, conversationId)
    }

    private suspend fun requireOwner(conversationId: String, callerCustomerId: String, refusal: ConversationMessage) {
        if (!isOwner(conversationId, callerCustomerId)) {
            throw forbidden(refusal, callerCustomerId, conversationId)
        }
    }

    /** Whether [customerId] owns [conversationId]: its own row says so, never a share. */
    private suspend fun isOwner(conversationId: String, customerId: String): Boolean =
        conversationRepository.getConversationById(conversationId, customerId)?.customerId == customerId

    /** Whether [conversationId] is shared with [customerId] directly to edit: a public link makes no collaborator. */
    private suspend fun isCollaborator(conversationId: String, customerId: String): Boolean =
        shareRepository.getConversationShareRow(conversationId, customerId)?.role == ShareRole.EDIT

    private suspend fun requireEditOrOwner(conversationId: String, callerCustomerId: String, refusal: ConversationMessage) {
        val role = conversationService.getConversationRole(conversationId, callerCustomerId)
        if (role == null || !role.canEdit) {
            throw forbidden(refusal, callerCustomerId, conversationId)
        }
    }

    private fun forbidden(refusal: ConversationMessage, customerId: String, conversationId: String) =
        ConversationForbiddenException(refusal, params("customerId" to customerId, "conversationId" to conversationId))

    private companion object {
        /** What a fork copies at a time: as many messages as DynamoDB writes at once, or as much as their copies fit [ConversationReads.PAGE_HEAP_BYTES]. */
        const val FORK_BATCH_MESSAGES = 25
        const val FORK_BATCH_BYTES = 1600L * 1024
        /** As many as never store more than that. */
        const val FORK_LARGE_MESSAGES = 4
        /** What a fork keeps of each message it copies: where it stands, its id, and that in the set of those it copies. */
        const val COPY_HEAP_BYTES = 300L
        /** What DynamoDB charges for writing some bytes, in consistent reads of them. */
        const val COPIES_PER_READ = 4
        /** How long a fork whose source changed under it is told to wait. */
        const val FORK_RETRY_SECONDS = 1L
        /** More text than any model's window holds. */
        const val SNAPSHOT_REACH_BYTES = 8L * 1024 * 1024
        /** What a try counts for, refused or not: it reads where every message of the source stands. */
        const val FORK_ATTEMPT_BYTES = 256L * 1024
        /** What the smallest message counts for in the fork quota: it still costs a write and an embedding. */
        const val MIN_FORK_BYTES_PER_MESSAGE = 4L * 1024

        // Below the shared HTTP client's 60s request timeout, so a slow
        // generation surfaces as {title: null} instead of a client error.
        const val TITLE_AWAIT_TIMEOUT_MS = 45_000L
    }
}
