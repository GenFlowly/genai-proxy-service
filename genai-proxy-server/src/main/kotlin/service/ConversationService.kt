package com.genflowly.service

import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.ProjectMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
import com.genflowly.models.Conversation
import com.genflowly.models.GenerateTextResponse
import com.genflowly.models.Message
import com.genflowly.models.Prompt
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.api.GetConversationResponse
import com.genflowly.models.api.MessageSender
import com.genflowly.models.api.PromptAndResponse
import com.genflowly.models.api.MessageUsageResponse
import com.genflowly.models.api.VendorUsageTotals
import com.genflowly.observability.Metrics
import com.genflowly.providers.S3Provider
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PendingRun
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.ReadStamp
import com.genflowly.repository.TouchResult
import com.genflowly.utils.HeapWeight
import com.genflowly.utils.SharedMessageView
import com.genflowly.utils.StoredJson
import com.genflowly.utils.StoredTextScrub
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.slf4j.LoggerFactory

class ConversationAccessDeniedException(
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
) : Exception(serverMessage.text(params)), HasServerMessage

class RunAnswerForbiddenException : Exception(GenerationMessage.GENERATION_RUN_ANSWER_FORBIDDEN.english), HasServerMessage {
    override val serverMessage = GenerationMessage.GENERATION_RUN_ANSWER_FORBIDDEN
    override val params = emptyMap<String, String>()
}

/** A build conversation's content asked for outside the Mac app; routes answer it with 403. */
class ConversationOpensInMacAppException : Exception(ConversationMessage.CONVERSATION_OPENS_IN_MAC_APP.english), HasServerMessage {
    override val serverMessage = ConversationMessage.CONVERSATION_OPENS_IN_MAC_APP
    override val params = emptyMap<String, String>()
}

class ConversationArchivedException : Exception(ConversationMessage.CONVERSATION_ARCHIVED_SHARE.english), HasServerMessage {
    override val serverMessage = ConversationMessage.CONVERSATION_ARCHIVED_SHARE
    override val params = emptyMap<String, String>()
}

private const val PUBLIC_CUSTOMER_ID = "PUBLIC"

private val webSourcesJsonParser = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }

/**
 * The conversational content domain: role resolution, history assembly and
 * message persistence — everything the generation and voice flows need per
 * turn. Lifecycle administration (titles, archiving, listing, sharing) lives
 * in ConversationManagementService.
 */
class ConversationService(
    private val conversationRepository: ConversationRepository,
    private val shareRepository: ShareRepository,
    private val customerProfileRepository: CustomerProfileRepository,
    private val projectRepository: ProjectRepository,
    private val customerBlockRepository: com.genflowly.repository.CustomerBlockRepository,
    private val contentFilter: ContentFilter,
    /** Where the files a reply generated are; they go with a reply that is refused. */
    private val files: S3Provider? = null
) {
    private val logger = LoggerFactory.getLogger("ConversationService")


    /** Async memory-extraction outcome for a message ("[]" = nothing learned). */
    suspend fun setMessageLearnedFacts(conversationId: String, messageId: String, factsJson: String) =
        conversationRepository.setMessageLearnedFacts(conversationId, messageId, factsJson)

    /** Adds a durable run to the set generating this conversation's reply (reload rediscovery). */
    suspend fun addPendingRun(customerId: String, conversationId: String, run: PendingRun): Boolean =
        conversationRepository.addPendingRun(customerId, conversationId, run)

    /** Removes one finished run from the pending set (the other vendors' runs stay reattachable). */
    suspend fun removePendingRun(customerId: String, conversationId: String, run: PendingRun): Boolean =
        conversationRepository.removePendingRun(customerId, conversationId, run)

    /** The durable runs currently generating this conversation's reply — one per in-flight vendor. */
    suspend fun getPendingRuns(customerId: String, conversationId: String): List<PendingRun> =
        conversationRepository.getPendingRuns(customerId, conversationId)

    /**
     * The run ids currently pending for [conversationId] IF [callerCustomerId] may
     * access it (owner or share recipient); throws ConversationAccessDeniedException
     * otherwise. Used to authorize run reattach: you may only watch a run that
     * is a pending run of a conversation you can access. Answering a paused run
     * needs more: see pendingRunIdsIfCanAnswer. With [withholdBuildContent], a
     * build conversation's runs are refused ([requireContentReadable]).
     */
    suspend fun pendingRunIdsIfAccessible(
        conversationId: String,
        callerCustomerId: String,
        withholdBuildContent: Boolean = false
    ): PendingRunIds {
        val conversation = conversationRepository.getConversationById(conversationId)
        if (conversation == null || roleOn(conversationId, conversation, callerCustomerId) == null) {
            throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)
        }
        conversation.requireContentReadable(withholdBuildContent)
        return PendingRunIds.of(conversation.customerId, conversationRepository.getPendingRuns(conversation.customerId, conversationId))
    }

    /**
     * The run ids pending for [conversationId] IF [callerCustomerId] may answer
     * them: the owner, or someone the conversation is shared with directly to
     * edit (and not blocked either way). A viewer or a public-link visitor gets
     * RunAnswerForbiddenException; no access at all, ConversationAccessDeniedException.
     * An answer can approve an email or a tool call, so reading the
     * conversation is not enough. With [withholdBuildContent], a build
     * conversation's runs are refused ([requireContentReadable]).
     */
    suspend fun pendingRunIdsIfCanAnswer(
        conversationId: String,
        callerCustomerId: String,
        withholdBuildContent: Boolean = false
    ): PendingRunIds {
        val conversation = conversationRepository.getConversationById(conversationId)
            ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)
        val owner = conversation.customerId
        val canAnswer = owner == callerCustomerId ||
            (shareRepository.getConversationShare(conversationId, callerCustomerId) == ShareRole.EDIT &&
                !customerBlockRepository.isBlockedEitherWay(callerCustomerId, owner))
        if (!canAnswer) {
            getConversationRole(conversationId, callerCustomerId)
                ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)
            throw RunAnswerForbiddenException()
        }
        conversation.requireContentReadable(withholdBuildContent)
        return PendingRunIds.of(owner, conversationRepository.getPendingRuns(owner, conversationId))
    }

    /**
     * Refuses a build conversation's content (its messages, their activity,
     * its runs) to a caller outside the Mac app ([withholdBuildContent], see
     * `withholdsBuildContent`) with ConversationOpensInMacAppException. Check
     * access first, so a caller with none learns nothing of the space.
     */
    private fun Conversation.requireContentReadable(withholdBuildContent: Boolean) {
        if (withholdBuildContent && space == Space.BUILD) throw ConversationOpensInMacAppException()
    }

    /**
     * [requireContentReadable] where the conversation's row isn't loaded yet:
     * it's read only for a caller outside the Mac app. A missing row refuses
     * nothing; the caller's own access check answers for it.
     */
    suspend fun requireContentReadable(conversationId: String, withholdBuildContent: Boolean) {
        if (!withholdBuildContent) return
        conversationRepository.getConversationById(conversationId)?.requireContentReadable(withholdBuildContent = true)
    }

    /**
     * Returns the effective role [callerCustomerId] has on [conversationId]:
     * [ShareRole.OWNER] if they own it, otherwise the role from a direct share,
     * otherwise the PUBLIC role if one exists, otherwise null (no access). A
     * signed-in caller who has a block with the owner gets no PUBLIC role; a
     * signed-out caller has no identity to check, so public links keep working.
     */
    suspend fun getConversationRole(conversationId: String, callerCustomerId: String): ShareRole? {
        val conversation = conversationRepository.getConversationById(conversationId) ?: return null
        return roleOn(conversationId, conversation, callerCustomerId)
    }

    /** [conversationId]'s row for a read of its content; a deleted conversation has nothing to read, whatever is left of its row. */
    private suspend fun undeletedConversation(conversationId: String): Conversation? =
        conversationRepository.getConversationById(conversationId)?.takeUnless { it.deleted }

    /** [getConversationRole] for [conversationId]'s row, already read as [conversation]. */
    private suspend fun roleOn(conversationId: String, conversation: Conversation, callerCustomerId: String): ShareRole? =
        accessOn(conversationId, conversation, callerCustomerId)?.role

    /** How a caller reaches a conversation: as its owner, through a share made to them, or through its public link. */
    private enum class Via { OWNER, DIRECT, PUBLIC }

    private data class Access(val role: ShareRole, val via: Via)

    /** [callerCustomerId]'s role on [conversation] and how they have it; null when they have none (see [getConversationRole]). */
    private suspend fun accessOn(conversationId: String, conversation: Conversation, callerCustomerId: String): Access? {
        if (conversation.customerId == callerCustomerId) return Access(ShareRole.OWNER, Via.OWNER)

        if (callerCustomerId != PUBLIC_CUSTOMER_ID) {
            shareRepository.getConversationShare(conversationId, callerCustomerId)?.let { return Access(it, Via.DIRECT) }
        }

        shareRepository.getConversationShare(conversationId, PUBLIC_CUSTOMER_ID) ?: return null
        if (callerCustomerId != PUBLIC_CUSTOMER_ID &&
            customerBlockRepository.isBlockedEitherWay(callerCustomerId, conversation.customerId)
        ) return null
        // The public link is read-only whatever its row says (SharePolicy grants it VIEW only).
        return Access(ShareRole.VIEW, Via.PUBLIC)
    }

    /**
     * The message [messageId] of [conversationId] if [callerCustomerId] may
     * read it unredacted: they can access the conversation and authored that
     * message, the rule [getConversationHistory] applies to the activity log.
     * Null otherwise, and when there is no such message. With
     * [withholdBuildContent], a build conversation's messages are refused
     * ([requireContentReadable]).
     */
    suspend fun messageIfAuthor(
        conversationId: String,
        messageId: String,
        callerCustomerId: String,
        withholdBuildContent: Boolean = false
    ): Message? {
        val conversation = undeletedConversation(conversationId) ?: return null
        roleOn(conversationId, conversation, callerCustomerId) ?: return null
        conversation.requireContentReadable(withholdBuildContent)
        return conversationRepository.getMessage(conversationId, messageId)?.takeIf { it.customerId == callerCustomerId }
    }

    /**
     * Title-only lookup with the same access gating as [getConversationHistory]
     * (owner, direct share, or PUBLIC — anonymous callers pass "PUBLIC").
     * Serves the edge worker's link-preview <title>/og:title injection, which
     * must not pull the full message history on every page load.
     */
    suspend fun getConversationTitle(conversationId: String, callerCustomerId: String): String? {
        getConversationRole(conversationId, callerCustomerId)
            ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)

        val owner = undeletedConversation(conversationId)
            ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND)

        return conversationRepository.getConversationTitle(conversationId, owner.customerId)
    }

    /**
     * The conversation's turns for a caller who may read it. With
     * [withholdBuildContent] (a caller that isn't the Mac app), a build
     * conversation comes back with its title, space and the caller's role
     * only: its messages are never read.
     *
     * Each message is whole only for its author. Anyone else (the owner
     * reading a collaborator's turn, a share recipient, a public-link reader
     * signed in or not) gets what the conversation page renders: the text,
     * the model, the attachments' names without their storage keys, the
     * redacted activity log and sources, and the sender as a per-conversation
     * alias with their display name (and picture, unless they read through
     * the public link). Instruction ids, tokens and costs stay with the
     * author; run ids go to every signed-in reader (see the reattach route).
     */
    suspend fun getConversationHistory(
        conversationId: String,
        customerId: String,
        withholdBuildContent: Boolean = false
    ): GetConversationResponse {
        val owner = undeletedConversation(conversationId)
            ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)
        val access = accessOn(conversationId, owner, customerId)
            ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)
        val role = access.role

        if (withholdBuildContent && owner.space == Space.BUILD) {
            return GetConversationResponse(
                promptAndResponseList = emptyList(),
                title = conversationRepository.getConversationTitle(conversationId, owner.customerId),
                role = role,
                space = Space.BUILD,
                contentWithheld = true
            )
        }

        val messages = openedMessages(conversationId, customerId).sortedBy { it.sequence }

        val pairs = mutableListOf<PromptAndResponse>()
        // Author profiles, one lookup per distinct author (owner + share
        // recipients who wrote); a missing profile leaves just the alias.
        val senderCache = mutableMapOf<String, MessageSender>()
        val aliases = SharedMessageView.aliases(messages.map { it.customerId })
        val showPictures = access.via != Via.PUBLIC
        // User-message ids of the turn currently being accumulated. A turn can
        // span several persisted user-message copies when parallel per-vendor
        // streams raced each other — those copies chain off this turn's ids and
        // repeat the same prompt, and must merge into a single pair.
        var currentTurnUserIds = mutableSetOf<String>()
        var currentTurnPrompt: String? = null
        var i = 0
        while (i < messages.size) {
            val msg = messages[i]
            if (msg.role == "user") {
                val isParallelDuplicate = pairs.isNotEmpty() &&
                    msg.text == currentTurnPrompt &&
                    currentTurnUserIds.contains(msg.previousMessageId)

                val responses = mutableListOf<GenerateTextResponse>()
                while (i + 1 < messages.size) {
                    val nextMsg = messages[i + 1]
                    if (nextMsg.role == "assistant") {
                        val config = nextMsg.aiConfig.firstOrNull()
                        val vendor = config?.aiVendor?.name
                        val viewerIsAuthor = nextMsg.customerId == customerId
                        responses.add(
                            GenerateTextResponse(
                                text = nextMsg.text,
                                aiVendor = vendor,
                                model = config?.model,
                                conversationId = conversationId,
                                messageId = nextMsg.messageId,
                                inputTokens = nextMsg.inputTokens.takeIf { viewerIsAuthor },
                                outputTokens = nextMsg.outputTokens.takeIf { viewerIsAuthor },
                                totalTokens = nextMsg.totalTokens.takeIf { viewerIsAuthor },
                                tokensReadFromCache = nextMsg.tokensReadFromCache.takeIf { viewerIsAuthor },
                                reasoningTokens = nextMsg.reasoningTokens.takeIf { viewerIsAuthor },
                                costUsd = nextMsg.costUsd.takeIf { viewerIsAuthor },
                                reasoningCostUsd = nextMsg.reasoningCostUsd.takeIf { viewerIsAuthor },
                                usageByModel = nextMsg.costShares().takeIf { viewerIsAuthor },
                                stopReason = nextMsg.stopReason,
                                error = nextMsg.errorJson?.let(StoredJson::verbatim),
                                activity = nextMsg.activityJson?.let(StoredJson::verbatim),
                                learnedFacts = nextMsg.learnedFactsJson?.let(StoredJson::verbatim),
                                webSources = nextMsg.webSourcesJson?.let(StoredJson::verbatim),
                                generatedAttachments = if (viewerIsAuthor) nextMsg.attachments else SharedMessageView.withoutKeys(nextMsg.attachments)
                            )
                        )
                        i++ // consume next message
                    } else {
                        break
                    }
                }

                if (isParallelDuplicate) {
                    currentTurnUserIds.add(msg.messageId)
                    val last = pairs.removeAt(pairs.size - 1)
                    // Keep the first copy's createdAt/sender — it marks when the turn was sent
                    pairs.add(last.copy(responses = (last.responses ?: emptyList()) + responses))
                } else {
                    val viewerIsAuthor = msg.customerId == customerId
                    val prompt = if (viewerIsAuthor) {
                        Prompt(instructionId = msg.instructionId ?: "", instructionVersion = msg.instructionVersion ?: "", prompt = msg.text, attachments = msg.attachments)
                    } else {
                        Prompt(instructionId = "", instructionVersion = "", prompt = msg.text, attachments = SharedMessageView.withoutKeys(msg.attachments))
                    }
                    currentTurnUserIds = mutableSetOf(msg.messageId)
                    currentTurnPrompt = msg.text
                    val sender = resolveSender(msg.customerId, customerId, aliases.getValue(msg.customerId), showPictures, senderCache)
                    pairs.add(PromptAndResponse(prompt, responses, msg.createdAt, sender, msg.messageId))
                }
            }
            i++
        }

        val title = conversationRepository.getConversationTitle(conversationId, owner.customerId)

        // Whole-conversation usage + exact cost per vendor, so clients can show
        // totals instead of only per-turn numbers: the viewer's own replies only
        val vendorTotals = messages
            .filter { it.role == "assistant" && it.customerId == customerId }
            .groupBy { it.aiConfig.firstOrNull()?.aiVendor?.name ?: "UNKNOWN" }
            .map { (vendor, msgs) ->
                VendorUsageTotals(
                    aiVendor = vendor,
                    inputTokens = msgs.sumOf { it.inputTokens ?: 0 },
                    outputTokens = msgs.sumOf { it.outputTokens ?: 0 },
                    totalTokens = msgs.sumOf { it.totalTokens ?: 0 },
                    tokensReadFromCache = msgs.sumOf { it.tokensReadFromCache ?: 0 },
                    reasoningTokens = msgs.sumOf { it.reasoningTokens ?: 0 },
                    costUsd = msgs.mapNotNull { it.costUsd }.takeIf { it.isNotEmpty() }
                        ?.sum()?.let { Math.round(it * 1e10) / 1e10 },
                    reasoningCostUsd = msgs.mapNotNull { it.reasoningCostUsd }.takeIf { it.isNotEmpty() }
                        ?.sum()?.let { Math.round(it * 1e10) / 1e10 }
                )
            }

        // Surface in-flight durable runs so a reloading client can reattach. A
        // multi-vendor turn fans out to one run per vendor, so there can be several.
        // Anyone signed in who may read the conversation may watch them live: the
        // reattach stream gives whoever isn't the turn's author the redacted frames
        // (RunActivity). An anonymous reader can't reattach, so gets no ids.
        val runIdsVisible = customerId != PUBLIC_CUSTOMER_ID
        val pendingRuns = conversationRepository.getPendingRuns(owner.customerId, conversationId)
        if (pendingRuns.isNotEmpty() && pairs.isNotEmpty()) {
            // Those assistant messages aren't persisted yet. Add one in-flight
            // placeholder per run, each carrying the real responseMessageId + runId
            // + vendor/model the run will persist under, so the reloading client
            // renders a card per vendor, reattaches each to its own run, and fetches
            // usage/cost by id once each finishes. Skip a run whose message already
            // landed (it completed between the run starting and this read).
            val lastPair = pairs.last()
            val existingIds = lastPair.responses?.mapNotNull { it.messageId }?.toSet() ?: emptySet()
            val placeholders = pendingRuns
                .filter { it.responseMessageId !in existingIds }
                .map {
                    GenerateTextResponse(
                        text = "",
                        aiVendor = it.vendor,
                        model = it.model,
                        conversationId = conversationId,
                        messageId = it.responseMessageId,
                        inFlight = true,
                        runId = it.runId.takeIf { runIdsVisible },
                    )
                }
            if (placeholders.isNotEmpty()) {
                pairs[pairs.size - 1] = lastPair.copy(
                    responses = (lastPair.responses ?: emptyList()) + placeholders
                )
            }
        }
        // Backward-compatible single pointer (first pending run) for older clients.
        val pendingRunId = pendingRuns.firstOrNull()?.runId?.takeIf { runIdsVisible }
        return GetConversationResponse(pairs, title, role, vendorTotals, pendingRunId, space = owner.space)
    }

    /**
     * Display identity of the message author [author] for [viewer]: the
     * viewer's own messages carry their id, anyone else's the per-conversation
     * [alias]; the picture only when [showPicture]. A missing profile leaves
     * just the id or alias, so history still renders.
     */
    private suspend fun resolveSender(
        author: String,
        viewer: String,
        alias: String,
        showPicture: Boolean,
        cache: MutableMap<String, MessageSender>
    ): MessageSender = cache.getOrPut(author) {
        val profile = customerProfileRepository.getCustomerProfileByCustomerId(author)
        MessageSender(
            customerId = if (author == viewer) author else alias,
            name = profile?.get("name")?.s(),
            picture = when {
                author == viewer -> profile?.get("picture")?.s()
                showPicture -> profile?.let(CustomerProfileRepository::shownPicture)
                else -> null
            }
        )
    }

    suspend fun createConversation(
        customerId: String,
        client: String,
        projectId: String? = null,
        space: Space = Space.CHAT
    ): String {
        val conversation = Conversation(
            customerId = customerId, client =
            client,
            projectId = projectId,
            space = space
        )
        conversationRepository.createConversation(conversation)
        return conversation.conversationId
    }

    /**
     * Returns a conversation id the caller may write to: creates a fresh
     * conversation when none is given, otherwise enforces write access
     * (OWNER/EDIT) on the existing one. [space] is the space of the turn's
     * agent: a new conversation is born in it, and an existing one must be in
     * it (AGENT_NOT_IN_CONVERSATION_SPACE), read from the row the access check
     * already loads. [projectId] only applies to the create branch — it
     * places the new conversation in that project, which must be in [space]
     * too (PROJECT_NOT_IN_CONVERSATION_SPACE).
     * [prompt] from someone the conversation is shared with goes through the
     * content filter, since the owner and other recipients will see it. A
     * conversation that was deleted or takes no more ([requireRoom]) is refused.
     */
    suspend fun resolveWritableConversationId(
        customerId: String,
        client: String,
        conversationId: String? = null,
        projectId: String? = null,
        prompt: String? = null,
        space: Space = Space.CHAT
    ): String {
        if (conversationId.isNullOrBlank()) {
            // A project that doesn't exist for this customer is dropped rather
            // than failing the generation: sending a message must never fail
            // because a sidebar grouping went stale (e.g. the project was
            // deleted between selecting it and sending the first message).
            val validProjectId = projectId?.takeIf { it.isNotBlank() }?.let {
                val project = projectRepository.getProject(customerId, it)
                if (project != null) {
                    requireInput(project.space == space, ProjectMessage.PROJECT_NOT_IN_CONVERSATION_SPACE)
                    it
                } else {
                    logger.warn("Dropping unknown project $it for new conversation of customer $customerId")
                    null
                }
            }
            return createConversation(customerId, client, validProjectId, space)
        }
        // Enforce that the caller can write to this conversation. New conversations
        // just created above have no shares yet, so this check only applies when
        // continuing an existing one.
        val conversation = conversationRepository.getConversationById(conversationId)
        val role = conversation?.let { roleOn(conversationId, it, customerId) }
        if (conversation == null || role == null || !role.canEdit) {
            throw writeForbidden(customerId, conversationId)
        }
        if (conversation.deleted) throw ConversationRefusedException.deleted()
        requireInput(conversation.space == space, ConversationMessage.AGENT_NOT_IN_CONVERSATION_SPACE)
        if (role == ShareRole.EDIT && prompt != null) {
            if (!contentFilter.isAllowed(prompt)) {
                logger.warn("Refused a post into shared conversation $conversationId: it breaks the content rules")
                throw ContentBlockedException(ModerationMessage.MESSAGE_CONTENT_BLOCKED)
            }
        }
        requireRoom(conversationId)
        return conversationId
    }

    /**
     * Every message as [viewer] may read it, counted as it is read: refused (CONVERSATION_TOO_LARGE)
     * once they take more than one answer may.
     */
    private suspend fun openedMessages(conversationId: String, viewer: String): List<Message> {
        val reads = conversationRepository.reads
        if (reads.knownTooLarge.get(conversationId) != null) throw ConversationRefusedException.tooLarge()
        return reads.gather(viewer, tooLarge = { reads.knownTooLarge.put(conversationId, true); ConversationRefusedException.tooLarge() }) { gathering ->
            buildList {
                conversationRepository.messagesToOpen(conversationId).collect { stored ->
                    val message = opened(stored, viewerIsAuthor = stored.customerId == viewer)
                    gathering.take(HeapWeight.ofOpened(message))
                    add(message)
                }
            }
        }
    }

    /**
     * [message] with its logs as its reader may see them, still text. The activity log's memory step and the learned facts
     * carry the turn author's actual memory texts (assistant messages inherit the author's
     * customerId), so every other viewer (the owner reading a recipient's turn, share recipients,
     * PUBLIC) gets counts only; the reply's knowledge sources, its own and its tool calls', follow
     * the same rule. Rows from before replies were scrubbed at write time can hold a vendor's
     * words (UA-514), so even the author reads them through the scrub.
     */
    private fun opened(message: Message, viewerIsAuthor: Boolean): Message = message.copy(
        errorJson = message.errorJson?.let { if (viewerIsAuthor) StoredJson.rewritten(it, StoredTextScrub::error) else SharedMessageView.errorJson(it) },
        activityJson = message.activityJson?.let { if (viewerIsAuthor) StoredJson.rewritten(it, StoredTextScrub::activity) else SharedMessageView.activityJson(it) },
        learnedFactsJson = message.learnedFactsJson?.takeIf { viewerIsAuthor }?.let { StoredJson.rewritten(it) { fact -> fact } },
        webSourcesJson = message.webSourcesJson?.let { if (viewerIsAuthor) StoredJson.rewritten(it) { source -> source } else SharedMessageView.sourcesJson(it) },
    )

    /** Refuses a turn (CONVERSATION_FULL) in a conversation that could no longer be opened after it. */
    private suspend fun requireRoom(conversationId: String) {
        if (conversationRepository.getExtent(conversationId).storedBytes > conversationRepository.reads.limits.turnBytes) {
            throw ConversationRefusedException.full()
        }
    }

    /**
     * Refuses a turn the engine runs and stores itself in a conversation that was deleted or takes no
     * more ([requireRoom]), and (CONVERSATION_WRITE_FORBIDDEN) in another account's that [customerId]
     * may not write to. Any other is left to the engine, which takes it only from the account that has
     * its row.
     */
    suspend fun requireRoomForTurn(conversationId: String, customerId: String) {
        val conversation = conversationRepository.getConversationById(conversationId)
        if (conversation != null && roleOn(conversationId, conversation, customerId)?.canEdit == true) {
            if (conversation.deleted) throw ConversationRefusedException.deleted()
            return requireRoom(conversationId)
        }
        if (conversationRepository.isAnotherAccounts(customerId, conversationId)) throw writeForbidden(customerId, conversationId)
    }

    private fun writeForbidden(customerId: String, conversationId: String) = ConversationAccessDeniedException(
        ConversationMessage.CONVERSATION_WRITE_FORBIDDEN,
        params("customerId" to customerId, "conversationId" to conversationId)
    )

    /**
     * The project the conversation is in, when [customerId] owns it. Null for
     * a conversation outside any project and for one shared with them: a
     * project belongs to its owner, so its memories never apply to anyone else.
     */
    suspend fun getOwnedConversationProjectId(conversationId: String, customerId: String): String? =
        conversationRepository.getConversationAttributes(conversationId, customerId)?.projectId

    // ─── Messages ─────────────────────────────────────────────────────────────

    /**
     * The assistant responses that answer [turnMessageId] (one per vendor,
     * plus regenerations), oldest first, without their activity logs, tool
     * calls and sources, read on [customerId]'s share.
     */
    suspend fun getTurnResponses(conversationId: String, turnMessageId: String, customerId: String): List<Message> =
        conversationRepository.getTurnResponses(conversationId, turnMessageId, customerId).sortedBy { it.sequence ?: 0 }

    /**
     * Takes [memoryId] out of every learned-facts list in the conversation, so
     * a deleted memory doesn't come back under its reply. Returns how many
     * messages changed. Read on [customerId]'s share.
     */
    suspend fun removeLearnedFact(conversationId: String, memoryId: String, customerId: String): Int {
        var changed = 0
        conversationRepository.getLearnedFactsNaming(conversationId, memoryId, customerId)
            .forEach { (messageId, factsJson) ->
                val facts = runCatching {
                    webSourcesJsonParser.parseToJsonElement(factsJson) as? kotlinx.serialization.json.JsonArray
                }.getOrNull() ?: return@forEach
                val kept = facts.filterNot {
                    (it as? kotlinx.serialization.json.JsonObject)?.get("memoryId")
                        ?.let { id -> (id as? kotlinx.serialization.json.JsonPrimitive)?.content } == memoryId
                }
                if (kept.size != facts.size) {
                    conversationRepository.setMessageLearnedFacts(
                        conversationId, messageId, kotlinx.serialization.json.JsonArray(kept).toString()
                    )
                    changed++
                }
            }
        return changed
    }

    suspend fun getMessage(
        conversationId: String,
        previousMessageId: String
    ): Message? {
        return conversationRepository.getMessage(conversationId, previousMessageId)
    }

    /**
     * [messageId]'s usage and cost, for the turn's author only: the spend is
     * theirs, so the history leaves it out for everyone else too. Null
     * otherwise, as when there is no such message, so nobody else can tell
     * the two apart. With [withholdBuildContent], a build conversation's
     * messages are refused ([requireContentReadable]); that reads the
     * conversation's row, since a message doesn't carry its conversation's space.
     */
    suspend fun getMessageUsage(
        conversationId: String,
        messageId: String,
        callerCustomerId: String,
        withholdBuildContent: Boolean = false
    ): MessageUsageResponse? {
        val message = conversationRepository.getMessage(conversationId, messageId) ?: return null
        if (message.customerId != callerCustomerId) return null
        if (withholdBuildContent) conversationRepository.getConversationById(conversationId)?.requireContentReadable(true)
        return MessageUsageResponse(
            inputTokens = message.inputTokens,
            outputTokens = message.outputTokens,
            totalTokens = message.totalTokens,
            tokensReadFromCache = message.tokensReadFromCache,
            reasoningTokens = message.reasoningTokens,
            costUsd = message.costUsd,
            reasoningCostUsd = message.reasoningCostUsd,
            usageByModel = message.costShares()
        )
    }

    /** The thread that ends at [messageId], oldest first, as a model reads it (`getThreadMessage`); [keep] hears of each message as it is read. */
    suspend fun getMessageThread(
        conversationId: String,
        messageId: String,
        keep: (Message) -> Unit = {},
    ): List<Message> {
        val messages = mutableListOf<Message>()
        var next: String? = messageId
        while (!next.isNullOrBlank()) {
            val message = conversationRepository.getThreadMessage(conversationId, next) ?: break
            keep(message)
            messages += message
            next = message.previousMessageId
        }

        return messages.reversed()
    }

    /** The end of a thread: how many messages it has, and the last few with only the start of their text. */
    class ThreadTail(val size: Int, val messages: List<Message>)

    /**
     * The thread that ends at [messageId], read back one message at a time: all are counted, the
     * last [keep] kept with [maxChars] of text and without logs, tools and sources.
     */
    suspend fun getThreadTail(conversationId: String, messageId: String, keep: Int, maxChars: Int): ThreadTail {
        var size = 0
        val newestFirst = mutableListOf<Message>()
        var next: String? = messageId
        while (!next.isNullOrBlank()) {
            val message = getMessage(conversationId, next) ?: break
            size++
            if (newestFirst.size < keep) {
                newestFirst += message.copy(
                    text = message.text.take(maxChars), systemPrompt = "", attachments = emptyList(),
                    toolCallsJson = null, toolResultsJson = null, webSourcesJson = null, activityJson = null, errorJson = null,
                )
            }
            next = message.previousMessageId
        }
        return ThreadTail(size, newestFirst.reversed())
    }

    /**
     * Stores [message] and returns its id. Throws [ConversationRefusedException.deleted], with nothing
     * stored, when the conversation was deleted before or while the message was made (typically a
     * reply still generating): a prompt then reaches no model, and a reply leaves nothing behind. Any
     * other exception means that [message] is not stored; its usage is counted all the same.
     */
    suspend fun addMessageInConversation(
        message: Message
    ): String {
        val updateSequenceMessage = try {
            updateSequenceOfMessageInConversation(message)
        } catch (e: Exception) {
            conversationRepository.countUsage(message)
            throw e
        }
        currentCoroutineContext().ensureActive()
        // One step, whatever becomes of the request: a stored message its conversation doesn't know of reaches no Mac.
        withContext(NonCancellable) {
            try {
                conversationRepository.createMessage(updateSequenceMessage)
                if (!touchConversationForMessage(message)) {
                    // Deleted between the two writes.
                    runCatching { conversationRepository.deleteMessage(message.conversationId, updateSequenceMessage.messageId) }
                        .onFailure { logger.warn("Message {} of a deleted conversation could not be removed: {}", updateSequenceMessage.messageId, it.javaClass.simpleName) }
                    throw ConversationRefusedException.deleted()
                }
            } catch (e: ConversationRefusedException) {
                if (!e.isDeleted) throw e
                Metrics.count("conversation_late_message_dropped_total")
                logger.info("Dropped message ${updateSequenceMessage.messageId}: conversation ${message.conversationId} was deleted")
                deleteGeneratedFiles(message)
                throw e
            }
            conversationRepository.recordBuildMessages(message.customerId, message.conversationId, listOf(updateSequenceMessage.messageId))
        }
        return updateSequenceMessage.messageId
    }

    /**
     * Deletes the files a refused [reply] generated: a conversation's deletion finds its files through its
     * messages, and no message names these. A prompt's own files stay: they are the caller's to send again.
     */
    private suspend fun deleteGeneratedFiles(reply: Message) {
        val keys = reply.attachments.map { it.s3Key }.filter { it.startsWith("customers/${reply.customerId}/") }
        val store = files?.takeIf { it.isConfigured } ?: return
        if (reply.role != "assistant" || keys.isEmpty()) return
        runCatching {
            store.deleteObjects(keys)
            keys.forEach { key -> store.deleteAllVersions(key) { it == key } }
        }.onFailure { logger.warn("The files of dropped reply {} could not all be deleted: {}", reply.messageId, it.javaClass.simpleName) }
    }

    /**
     * Bumps the conversation's updatedAt so the history sidebar orders by last
     * activity. The Conversation row is keyed by the OWNER's customerId; for a
     * message from a share recipient the first touch misses (condition guard),
     * so resolve the owner and touch their row instead. Best-effort — never
     * fails the message write. Returns false only when the conversation is
     * known to be gone.
     */
    private suspend fun touchConversationForMessage(message: Message): Boolean {
        val vendors = message.aiConfig.map { it.aiVendor.name }.toSet()
        // A reply is news for the owner; their own message means they've read the rest. A
        // reply the user stopped isn't news: they were there, and it's saved after their read.
        // A share recipient's message stamps nothing on the owner's row.
        val replied = message.role == "assistant" && message.stopReason != "cancelled"
        val own = conversationRepository.touchConversation(
            message.customerId, message.conversationId, vendors, if (replied) ReadStamp.REPLIED else ReadStamp.READ
        )
        if (own != TouchResult.NO_ROW) return true
        val conversation = try {
            conversationRepository.getConversationById(message.conversationId)
        } catch (e: Exception) {
            logger.warn("The owner of conversation {} could not be read: {}", message.conversationId, e.javaClass.simpleName)
            return true
        }
        val ownerCustomerId = conversation?.customerId ?: return false
        if (ownerCustomerId == message.customerId) return false
        return conversationRepository.touchConversation(
            ownerCustomerId, message.conversationId, vendors, if (replied) ReadStamp.REPLIED else null
        ) != TouchResult.NO_ROW
    }

    /** The owner read the conversation; false for anyone else. */
    suspend fun markConversationRead(customerId: String, conversationId: String): Boolean =
        conversationRepository.markConversationRead(customerId, conversationId)

    private suspend fun updateSequenceOfMessageInConversation(message: Message):
            Message {
        val previousMessage = message.previousMessageId
            ?.takeIf { it.isNotBlank() }
            ?.let { getMessage(message.conversationId, it) }
        if (previousMessage != null) {
            // previousMessage.sequence + 1 alone collides whenever two messages
            // chain off the same parent — parallel per-vendor sends, or a
            // Regenerate reusing the original turn's user message. A tie's
            // relative order is undefined (DDB scan order, not insertion
            // order), so "latest wins" display logic needs an unambiguous
            // sequence: always bump past whatever's newest in the conversation too.
            val latestSequence = conversationRepository.getExtent(message.conversationId).latestSequence
            message.sequence = maxOf(previousMessage.sequence?.plus(1) ?: 1, latestSequence + 1)
        }
        return message
    }

    suspend fun getLatestMessageId(conversationId: String): String? =
        conversationRepository.getExtent(conversationId).latestMessageId

    /**
     * Returns the user message of the turn currently being generated, if the
     * latest message in the conversation is a user message with the given
     * prompt text. Parallel per-vendor stream calls for the same turn must
     * attach to that message instead of each persisting its own copy —
     * otherwise history fragments into one request/response pair per vendor.
     */
    suspend fun findActiveTurnUserMessage(
        conversationId: String,
        promptText: String,
        attachmentIds: List<String> = emptyList(),
        toolResultsJson: String? = null
    ): Message? {
        val latest = getLatestMessageId(conversationId)?.let { getMessage(conversationId, it) } ?: return null
        return latest.takeIf {
            it.role == "user" && it.text == promptText &&
                    it.attachments.map { a -> a.attachmentId } == attachmentIds &&
                    it.toolResultsJson == toolResultsJson
        }
    }
}

/**
 * A conversation's pending run ids and its [owner], the account they run as:
 * only the owner's turns are kept as pending runs (addPendingRun writes the
 * owner's row), and the engine serves a run only to the account it ran as.
 * [authors] names the customer whose turn started each run, as recorded when
 * it started ([PendingRun.author]); [authorOf] falls back to the owner.
 * [macRunIds] are the runs a Mac app started ([PendingRun.onMac]).
 */
data class PendingRunIds(
    val owner: String,
    val runIds: Set<String>,
    val authors: Map<String, String> = emptyMap(),
    val macRunIds: Set<String> = emptySet(),
) {
    fun authorOf(runId: String): String = authors[runId] ?: owner

    companion object {
        fun of(owner: String, runs: List<com.genflowly.repository.PendingRun>) = PendingRunIds(
            owner, runs.map { it.runId }.toSet(), runs.associate { it.runId to it.authorOr(owner) },
            runs.filter { it.onMac }.map { it.runId }.toSet(),
        )
    }
}
