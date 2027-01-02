package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.ProjectMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
import com.genflowly.models.ContextSettings
import com.genflowly.models.Conversation
import com.genflowly.models.GenerateTextResponse
import com.genflowly.models.Message
import com.genflowly.models.Prompt
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.api.ConversationOutlineResponse
import com.genflowly.models.api.GetConversationResponse
import com.genflowly.models.api.MessageSender
import com.genflowly.models.api.OlderTurns
import com.genflowly.models.api.OutlineTurn
import com.genflowly.models.api.PromptAndResponse
import com.genflowly.models.api.MessageUsageResponse
import com.genflowly.observability.Metrics
import com.genflowly.providers.S3Provider
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.LARGEST_ROW_BYTES
import com.genflowly.repository.MessageHead
import com.genflowly.repository.NEWEST_MESSAGES
import com.genflowly.repository.PendingRun
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.ROW_RESERVE_BYTES
import com.genflowly.repository.ReadStamp
import com.genflowly.repository.TouchResult
import com.genflowly.utils.HeapWeight
import com.genflowly.utils.SharedMessageView
import com.genflowly.utils.StoredJson
import com.genflowly.utils.StoredTextScrub
import com.genflowly.utils.nameShownToOthers
import com.genflowly.utils.redactedForLog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.asFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.slf4j.LoggerFactory
import software.amazon.awssdk.core.exception.SdkException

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

/** A page of a conversation ends at this many messages, or at this much stored text, whichever comes first. */
const val PAGE_MESSAGES = 50
private const val PAGE_BYTES = 1024L * 1024

/** Messages read by id at a time: each may be 400 KB, and together they fit [ConversationReads.PAGE_HEAP_BYTES]. */
internal const val READ_BATCH = 10

private const val PREVIEW_CHARS = 120
/** The most prompts an outline reads by id, [READ_BATCH] a request. */
const val PROMPTS_BY_ID = 200

/** The most turns one page of an outline holds: their prompts are read by id. */
const val OUTLINE_PAGE_TURNS = PROMPTS_BY_ID
/** What an outline may read for its previews, in bytes DynamoDB reads. */
private const val OUTLINE_READ_BYTES = 64L * 1024 * 1024

/** How often a list of learned facts another writer keeps changing is read again. */
private const val LEARNED_FACTS_ATTEMPTS = 5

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

    /** The id of the reply that [runId] writes in [customerId]'s own conversation; null when it isn't pending there or can't be read now. */
    suspend fun replyOfRun(customerId: String, conversationId: String, runId: String): String? = try {
        getPendingRuns(customerId, conversationId).find { it.runId == runId }?.responseMessageId
    } catch (e: SdkException) {
        null
    }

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
        val conversation = conversationRepository.getConversationById(conversationId, callerCustomerId)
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
        val conversation = conversationRepository.getConversationById(conversationId, callerCustomerId)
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
    suspend fun requireContentReadable(conversationId: String, callerCustomerId: String, withholdBuildContent: Boolean) {
        if (!withholdBuildContent) return
        conversationRepository.getConversationById(conversationId, callerCustomerId)?.requireContentReadable(withholdBuildContent = true)
    }

    /**
     * Returns the effective role [callerCustomerId] has on [conversationId]:
     * [ShareRole.OWNER] if they own it, otherwise the role from a direct share,
     * otherwise the PUBLIC role if one exists, otherwise null (no access). A
     * signed-in caller who has a block with the owner gets no PUBLIC role; a
     * signed-out caller has no identity to check, so public links keep working.
     */
    suspend fun getConversationRole(conversationId: String, callerCustomerId: String): ShareRole? {
        val conversation = conversationRepository.getConversationById(conversationId, callerCustomerId) ?: return null
        return roleOn(conversationId, conversation, callerCustomerId)
    }

    /** [conversationId]'s row for a read of its content; a deleted conversation has nothing to read, whatever is left of its row. */
    private suspend fun undeletedConversation(conversationId: String, callerCustomerId: String): Conversation? =
        conversationRepository.getConversationById(conversationId, callerCustomerId)?.takeUnless { it.deleted }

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
        val conversation = undeletedConversation(conversationId, callerCustomerId) ?: return null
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

        val owner = undeletedConversation(conversationId, callerCustomerId)
            ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND)

        return conversationRepository.getConversationTitle(conversationId, owner.customerId)
    }

    /** Someone who may read [conversation]: checked by [readerOf], before anything of it is read. */
    private class Reader(val customerId: String, val conversation: Conversation, access: Access) {
        val conversationId = conversation.conversationId
        val role = access.role
        val isShownPictures = access.via != Via.PUBLIC
    }

    /** [customerId] as a reader of [conversationId]; ConversationAccessDeniedException when they are none, whether or not it exists. */
    private suspend fun readerOf(conversationId: String, customerId: String): Reader {
        val conversation = conversationRepository.getConversationById(conversationId, customerId)?.takeUnless { it.deleted }
            ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)
        val access = accessOn(conversationId, conversation, customerId)
            ?: throw ConversationAccessDeniedException(ConversationMessage.CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED)
        return Reader(customerId, conversation, access)
    }

    /** A build conversation as it is answered outside the Mac app: its title, space and [reader]'s role, and none of its messages read. */
    private suspend fun withheld(reader: Reader) = GetConversationResponse(
        promptAndResponseList = emptyList(),
        title = conversationRepository.getConversationTitle(reader.conversationId, reader.conversation.customerId),
        role = reader.role,
        space = Space.BUILD,
        contentWithheld = true
    )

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
     *
     * One that is more than a single answer may take comes as its newest whole
     * turns that fit, with [GetConversationResponse.older] for the rest.
     */
    suspend fun getConversationHistory(
        conversationId: String,
        customerId: String,
        withholdBuildContent: Boolean = false
    ): GetConversationResponse {
        val reader = readerOf(conversationId, customerId)
        if (withholdBuildContent && reader.conversation.space == Space.BUILD) return withheld(reader)

        // The runs before the messages: a reply saved in between is then read, and one saved later still has its run.
        val title = try {
            conversationRepository.getConversationTitle(conversationId, reader.conversation.customerId)
        } catch (e: SdkException) {
            logger.warn("Conversation {} opens without its title: {}", conversationId, e.javaClass.simpleName)
            null
        }
        val pendingRuns = conversationRepository.getPendingRuns(reader.conversation.customerId, conversationId)
        val messages = wholeChat(conversationId, customerId) ?: return page(reader, cursor = null, mostMessages = Int.MAX_VALUE, mostBytes = Long.MAX_VALUE)
        val byId = messages.associateBy { it.messageId }
        val map = ChatMap(messages.map { MessageHead.of(it, usageOf = customerId) }.sortedWith(ChatMap.ORDER)) { a, b ->
            byId.getValue(a.messageId).text == byId.getValue(b.messageId).text
        }
        return answer(reader, map, 0, map.turns.size, byId, title, pendingRuns)
    }

    /**
     * One page of [getConversationHistory]: the conversation's newest turns, or with [cursor] the ones
     * before the page that named it. A page holds whole turns, up to [limit] messages and never more than
     * [PAGE_MESSAGES] or [PAGE_BYTES] of stored text, but at least one turn. Every page checks the
     * caller's access anew, and counts, names and redacts as the whole conversation does.
     */
    suspend fun getConversationPage(
        conversationId: String,
        customerId: String,
        limit: Int = PAGE_MESSAGES,
        cursor: String? = null,
        withholdBuildContent: Boolean = false
    ): GetConversationResponse {
        val reader = readerOf(conversationId, customerId)
        if (withholdBuildContent && reader.conversation.space == Space.BUILD) return withheld(reader)
        return page(reader, cursor, limit.coerceIn(1, PAGE_MESSAGES), PAGE_BYTES)
    }

    private suspend fun page(reader: Reader, cursor: String?, mostMessages: Int, mostBytes: Long): GetConversationResponse {
        val before = ChatCursor.read(cursor, reader.conversationId)
        // Before the messages: a reply saved by then is named in it, and one saved later still has its run in it.
        val head = conversationRepository.getConversationHead(reader.conversation.customerId, reader.conversationId)
        return conversationRepository.reads.gather(reader.customerId, tooLarge = ConversationRefusedException::tooLarge) { room ->
            val map = ChatPart(conversationRepository, reader.conversation, reader.customerId).read(head, before, room)
            val end = if (before == null) map.turns.size else map.turns.indexOfFirst { it.prompt.messageId == before }
            if (end < 0) invalidInput(ConversationMessage.CONVERSATION_CURSOR_INVALID)
            val messages = mutableMapOf<String, Message>()
            val leftOut = mutableSetOf<String>()
            var from = end
            // The index can still list turns that were deleted a moment ago: a page of nothing else would look like an empty chat.
            do {
                from = readTurns(reader, map.turns, from, mostMessages, mostBytes, room, messages, leftOut)
            } while (from > 0 && map.turns.subList(from, end).none { it.prompt.messageId in messages })
            answer(reader, map, from, end, messages, head.title, head.pendingRuns.takeIf { before == null }, leftOut)
        }
    }

    /** Every turn of the conversation as one line, for whoever may read it, named and redacted as its pages are. */
    suspend fun getConversationOutline(
        conversationId: String,
        customerId: String,
        withholdBuildContent: Boolean = false
    ): ConversationOutlineResponse {
        val reader = readerOf(conversationId, customerId)
        reader.conversation.requireContentReadable(withholdBuildContent)
        val head = conversationRepository.getConversationHead(reader.conversation.customerId, conversationId)
        return conversationRepository.reads.gather(customerId, tooLarge = ConversationRefusedException::tooLarge) { room ->
            val map = mapOf(reader, head, room)
            ConversationOutlineResponse(outlineOf(reader, map, map.turns, room))
        }
    }

    /**
     * One page of [getConversationOutline]: the newest [limit] turns, or with [cursor] those before the page that named it, at most
     * [OUTLINE_PAGE_TURNS]. Every page checks the caller's access anew.
     */
    suspend fun getConversationOutlinePage(
        conversationId: String,
        customerId: String,
        limit: Int = OUTLINE_PAGE_TURNS,
        cursor: String? = null,
        withholdBuildContent: Boolean = false
    ): ConversationOutlineResponse {
        val reader = readerOf(conversationId, customerId)
        reader.conversation.requireContentReadable(withholdBuildContent)
        val before = ChatCursor.read(cursor, conversationId)
        val head = conversationRepository.getConversationHead(reader.conversation.customerId, conversationId)
        return conversationRepository.reads.gather(customerId, tooLarge = ConversationRefusedException::tooLarge) { room ->
            val map = ChatPart(conversationRepository, reader.conversation, customerId).read(head, before, room)
            val end = if (before == null) map.turns.size else map.turns.indexOfFirst { it.prompt.messageId == before }
            if (end < 0) invalidInput(ConversationMessage.CONVERSATION_CURSOR_INVALID)
            val from = (end - limit.coerceIn(1, OUTLINE_PAGE_TURNS)).coerceAtLeast(0)
            ConversationOutlineResponse(
                outlineOf(reader, map, map.turns.subList(from, end), room),
                older = if (map.turnsBefore(from) == 0) null else OlderTurns(ChatCursor.before(map.turns[from], conversationId), map.turnsBefore(from)),
            )
        }
    }

    private suspend fun outlineOf(reader: Reader, map: ChatMap, turns: List<ChatTurn>, room: ConversationReads.Gathering): List<OutlineTurn> {
        turns.forEach { room.take(HeapWeight.ofOutlineTurn(it.replies.size)) }
        val previews = previewsOf(reader.conversationId, turns, room)
        val senders = mutableMapOf<String, MessageSender>()
        return turns.map { turn ->
            OutlineTurn(turn.prompt.messageId, turn.replies.map { it.messageId }, previews[turn.prompt.messageId].orEmpty(), senderOf(turn.prompt.author, reader, map, senders))
        }
    }

    /**
     * The start of each prompt of [turns], by its id. A few are read by id, the newest first; for more than [PROMPTS_BY_ID]
     * the whole conversation is read through, which takes far fewer requests. Past [OUTLINE_READ_BYTES] the rest go without.
     */
    private suspend fun previewsOf(conversationId: String, turns: List<ChatTurn>, room: ConversationReads.Gathering): Map<String, String> {
        val prompts = turns.map { it.prompt.messageId }
        val previews = mutableMapOf<String, String>()
        fun keep(texts: ConversationRepository.MessageTexts) = texts.byId.forEach { (id, text) ->
            val preview = startOf(text)
            room.take(HeapWeight.ofText(preview, parsed = false))
            previews[id] = preview
        }
        val pages = if (prompts.size > PROMPTS_BY_ID) conversationRepository.promptTexts(conversationId)
        else prompts.asReversed().chunked(READ_BATCH).asFlow().map { conversationRepository.getTexts(conversationId, it) }
        var readBytes = 0L
        pages.takeWhile { readBytes < OUTLINE_READ_BYTES }.collect { page ->
            readBytes += page.readBytes
            keep(page)
        }
        // Reading through is eventually consistent: a prompt sent a moment ago can be missing.
        prompts.takeLast(READ_BATCH).filter { it !in previews }.ifEmpty { null }?.let { keep(conversationRepository.getTexts(conversationId, it)) }
        return previews
    }

    /** The first [PREVIEW_CHARS] of [prompt], without half a character at the end. */
    private fun startOf(prompt: String): String =
        prompt.take(PREVIEW_CHARS).let { if (prompt.length > PREVIEW_CHARS && it.last().isHighSurrogate()) it.dropLast(1) else it }

    /** The conversation's map: every message the index lists, and those its row ([head]) names that the index doesn't list yet. */
    private suspend fun mapOf(reader: Reader, head: ConversationRepository.ConversationHead, room: ConversationReads.Gathering): ChatMap {
        val messages = chatHeads(conversationRepository, reader.conversationId, head.recentMessageIds, usageOf = reader.customerId, room)
        return ChatMap(messages, sameText = sameTextIn(conversationRepository, reader.conversationId, promptsToCompare(messages)))
    }

    /**
     * Reads the turns of a page that ends before [end] into [into], as [reader] may see them, and answers the
     * first one's place in [turns]. Goes back from the newest, a few messages at a time, until a further turn would take the page past
     * [mostMessages], [mostBytes] or [room]: how large a message is shows only in reading it, so at most
     * [READ_BATCH] of them are read for nothing. The newest turn always comes, whatever it takes: its prompt and its newest replies,
     * and in [leftOut] those there is no [room] for, so the turns before it can be reached.
     */
    private suspend fun readTurns(
        reader: Reader, turns: List<ChatTurn>, end: Int, mostMessages: Int, mostBytes: Long, room: ConversationReads.Gathering, into: MutableMap<String, Message>,
        leftOut: MutableSet<String>,
    ): Int {
        var oldest = end
        var count = 0
        while (oldest > 0 && (oldest == end || count + turns[oldest - 1].messages.size <= mostMessages)) count += turns[--oldest].messages.size
        /** The newest turn's prompt first: whatever is left out, it isn't. */
        fun toRead(n: Int): List<MessageHead> =
            if (n == end - 1) listOf(turns[n].prompt) + (turns[n].messages - turns[n].prompt).asReversed() else turns[n].messages.asReversed()
        val batches = (end - 1 downTo oldest).asSequence().flatMap(::toRead).map { it.messageId }.chunked(READ_BATCH).iterator()
        val read = mutableMapOf<String, ConversationRepository.MessageToOpen?>()
        suspend fun take(messageId: String): ConversationRepository.MessageToOpen? {
            if (messageId !in read) {
                val batch = batches.next()
                val found = conversationRepository.getMessagesToOpen(reader.conversationId, batch).associateBy { it.message.messageId }
                batch.forEach { read[it] = found[it] }
            }
            return read.remove(messageId)
        }
        var from = end
        var bytes = 0L
        for (n in end - 1 downTo oldest) {
            val isNewest = n == end - 1
            val ofTurn = mutableListOf<Message>()
            val places = toRead(n)
            if (isNewest) room.take(HeapWeight.ofOutlineTurn(places.size))
            for ((i, place) in places.withIndex()) {
                val stored = take(place.messageId) ?: continue
                bytes += stored.storedBytes
                if (!isNewest && bytes > mostBytes) return from
                val message = opened(stored.message, viewerIsAuthor = stored.message.customerId == reader.customerId)
                val weight = HeapWeight.ofOpened(message)
                if (i == 0 && isNewest) {
                    room.take(weight)
                } else if (!room.takeIfRoom(weight)) {
                    if (!isNewest) return from
                    places.drop(i).mapTo(leftOut) { it.messageId }
                    ofTurn.associateByTo(into) { it.messageId }
                    return n
                }
                ofTurn += message
            }
            ofTurn.associateByTo(into) { it.messageId }
            from = n
        }
        return from
    }

    /**
     * The turns [from] until [end] of [map], whose [messages] are read, as [reader] gets them. [pendingRuns] are
     * the runs in flight, on the answer that holds the newest turns; null on an older page, which has neither them nor the totals.
     * Replies in [leftOut] come without what they say.
     */
    private suspend fun answer(
        reader: Reader, map: ChatMap, from: Int, end: Int, messages: Map<String, Message>, title: String?, pendingRuns: List<PendingRun>?, leftOut: Set<String> = emptySet(),
    ): GetConversationResponse {
        // Author profiles, one lookup per distinct author (owner + share
        // recipients who wrote); a missing profile leaves just the alias.
        val senders = mutableMapOf<String, MessageSender>()
        val pairs = map.turns.subList(from, end).mapNotNullTo(mutableListOf()) { turn ->
            val prompt = messages[turn.prompt.messageId] ?: return@mapNotNullTo null
            PromptAndResponse(
                promptOf(prompt, reader),
                turn.replies.mapNotNull { reply -> messages[reply.messageId]?.let { replyOf(it, reader) } ?: tooLargeReply(reply, reader).takeIf { reply.messageId in leftOut } },
                prompt.createdAt,
                senderOf(prompt.customerId, reader, map, senders),
                prompt.messageId
            )
        }

        // Surface in-flight durable runs so a reloading client can reattach. A
        // multi-vendor turn fans out to one run per vendor, so there can be several.
        // Anyone signed in who may read the conversation may watch them live: the
        // reattach stream gives whoever isn't the turn's author the redacted frames
        // (RunActivity). An anonymous reader can't reattach, so gets no ids; nor does
        // anyone get another account's engine run, which streams for that account
        // only and whose id names it.
        fun idFor(run: PendingRun) = run.runId.takeIf {
            reader.customerId != PUBLIC_CUSTOMER_ID && (!EngineRuns.isEngineRun(it) || EngineRuns.belongsTo(it, reader.customerId))
        }
        if (!pendingRuns.isNullOrEmpty() && pairs.isNotEmpty()) {
            // An old reply that is being generated again.
            val savedEarlier = pendingRuns.map { it.responseMessageId }.filter { map.isPart && it !in map }.ifEmpty { null }
                ?.let { ids -> conversationRepository.getMessageHeads(reader.conversationId, ids, usageOf = "").map { it.messageId } }.orEmpty()
            // Those assistant messages aren't persisted yet. Add one in-flight
            // placeholder per run, each carrying the real responseMessageId + runId
            // + vendor/model the run will persist under, so the reloading client
            // renders a card per vendor, reattaches each to its own run, and fetches
            // usage/cost by id once each finishes. Skip a run whose message already
            // landed (it completed between the run starting and this read).
            val lastPair = pairs.last()
            val placeholders = pendingRuns
                .filter { it.responseMessageId !in map && it.responseMessageId !in savedEarlier }
                .map {
                    GenerateTextResponse(
                        text = "",
                        aiVendor = it.vendor,
                        model = it.model,
                        conversationId = reader.conversationId,
                        messageId = it.responseMessageId,
                        inFlight = true,
                        runId = idFor(it),
                    )
                }
            if (placeholders.isNotEmpty()) {
                pairs[pairs.size - 1] = lastPair.copy(
                    responses = (lastPair.responses ?: emptyList()) + placeholders
                )
            }
        }
        return GetConversationResponse(
            pairs, title, reader.role,
            // Whole-conversation usage + exact cost per vendor, so clients can show
            // totals instead of only per-turn numbers: the viewer's own replies only
            vendorTotals = if (pendingRuns != null) map.vendorTotals(reader.customerId) else emptyList(),
            // Backward-compatible single pointer (first pending run) for older clients.
            pendingRunId = pendingRuns?.firstOrNull()?.let(::idFor),
            space = reader.conversation.space,
            older = if (map.turnsBefore(from) == 0) null else OlderTurns(
                cursor = ChatCursor.before(map.turns[from], reader.conversationId),
                turns = map.turnsBefore(from),
                usage = map.usageBefore(from, reader.customerId),
                instruction = map.instructionBefore(from, reader.customerId),
            ),
        )
    }

    /** [message] as its turn's prompt: with its instruction and the files' keys for its author only. */
    private fun promptOf(message: Message, reader: Reader): Prompt =
        if (message.customerId == reader.customerId) {
            Prompt(instructionId = message.instructionId ?: "", instructionVersion = message.instructionVersion ?: "", prompt = message.text, attachments = message.attachments)
        } else {
            Prompt(instructionId = "", instructionVersion = "", prompt = message.text, attachments = SharedMessageView.withoutKeys(message.attachments))
        }

    /** [message], [opened] for [reader], as a reply: with what it cost and its files' keys for its author only. */
    private fun replyOf(message: Message, reader: Reader): GenerateTextResponse {
        val config = message.aiConfig.firstOrNull()
        val viewerIsAuthor = message.customerId == reader.customerId
        return GenerateTextResponse(
            text = message.text,
            aiVendor = config?.aiVendor?.name,
            model = config?.model,
            conversationId = reader.conversationId,
            messageId = message.messageId,
            inputTokens = message.inputTokens.takeIf { viewerIsAuthor },
            outputTokens = message.outputTokens.takeIf { viewerIsAuthor },
            totalTokens = message.totalTokens.takeIf { viewerIsAuthor },
            tokensReadFromCache = message.tokensReadFromCache.takeIf { viewerIsAuthor },
            reasoningTokens = message.reasoningTokens.takeIf { viewerIsAuthor },
            costUsd = message.costUsd.takeIf { viewerIsAuthor },
            reasoningCostUsd = message.reasoningCostUsd.takeIf { viewerIsAuthor },
            usageByModel = message.costShares().takeIf { viewerIsAuthor },
            stopReason = message.stopReason,
            error = message.errorJson?.let(StoredJson::verbatim),
            activity = message.activityJson?.let(StoredJson::verbatim),
            learnedFacts = message.learnedFactsJson?.let(StoredJson::verbatim),
            webSources = message.webSourcesJson?.let(StoredJson::verbatim),
            generatedAttachments = if (viewerIsAuthor) message.attachments else SharedMessageView.withoutKeys(message.attachments)
        )
    }

    /** [reply] without what it says, for which the page has no room; its usage, on its author's page only ([MessageHead.usage]), still counts. */
    private fun tooLargeReply(reply: MessageHead, reader: Reader): GenerateTextResponse = GenerateTextResponse(
        text = "",
        aiVendor = reply.usage?.vendor,
        conversationId = reader.conversationId,
        messageId = reply.messageId,
        inputTokens = reply.usage?.inputTokens,
        outputTokens = reply.usage?.outputTokens,
        totalTokens = reply.usage?.totalTokens,
        tokensReadFromCache = reply.usage?.tokensReadFromCache,
        reasoningTokens = reply.usage?.reasoningTokens,
        costUsd = reply.usage?.costUsd,
        reasoningCostUsd = reply.usage?.reasoningCostUsd,
        usageByModel = reply.usage?.shares?.ifEmpty { null },
        error = ConversationMessage.CONVERSATION_REPLY_TOO_LARGE.let { buildJsonObject { put("error", it.english); put("code", it.name) } },
    )

    private suspend fun senderOf(author: String, reader: Reader, map: ChatMap, known: MutableMap<String, MessageSender>): MessageSender =
        resolveSender(author, reader.customerId, map.aliases.getValue(author), reader.isShownPictures, known)

    /**
     * Display identity of the message author [author] for [viewer]: the
     * viewer's own messages carry their id, anyone else's the per-conversation
     * [alias], and their name only when it holds no email address
     * ([nameShownToOthers]); the picture only when [showPicture]. A missing
     * profile leaves just the id or alias, so history still renders.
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
            name = profile?.get("name")?.s().let { if (author == viewer) it else nameShownToOthers(it) },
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
     * conversation that was deleted is refused (CONVERSATION_DELETED). One takes messages without end: what a turn sends is cut to its model's context.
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
        val conversation = conversationRepository.getConversationById(conversationId, customerId)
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
        return conversationId
    }

    /** Every message as [viewer] may read it, counted as it is read; null when they take more than one answer may. */
    private suspend fun wholeChat(conversationId: String, viewer: String): List<Message>? {
        val reads = conversationRepository.reads
        if (reads.knownTooLarge.get(conversationId) != null) return null
        return try {
            reads.gather(viewer, tooLarge = ConversationRefusedException::tooLarge) { gathering ->
                buildList {
                    conversationRepository.messagesToOpen(conversationId).collect { stored ->
                        val message = opened(stored, viewerIsAuthor = stored.customerId == viewer)
                        gathering.take(HeapWeight.ofOpened(message))
                        add(message)
                    }
                }
            }
        } catch (e: ConversationRefusedException) {
            if (e.serverMessage != ConversationMessage.CONVERSATION_TOO_LARGE) throw e
            reads.knownTooLarge.put(conversationId, true)
            null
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

    /** The conversation's newest messages without their content, in its order. [customerId] adds to it or owns it. */
    private suspend fun newestMessages(conversationId: String, customerId: String): List<MessageHead> =
        newestOf(conversationId, ownerOf(conversationId, customerId))

    /**
     * The account whose row of the conversation says what is new in it: the one it belongs to, whatever row [customerId] has by its id.
     * [customerId] themselves while it can't be found by its id, as just after it was made.
     */
    private suspend fun ownerOf(conversationId: String, customerId: String): String =
        conversationRepository.getConversationById(conversationId, customerId)?.customerId ?: customerId

    /** [newestMessages] of a conversation whose [owner] is known. */
    private suspend fun newestOf(conversationId: String, owner: String): List<MessageHead> =
        conversationRepository.getNewestMessages(conversationId, conversationRepository.getConversationHead(owner, conversationId).recentMessageIds)

    /** Refuses another reply (CONVERSATION_TURN_FULL) to the conversation's newest turn, which a new reply joins whatever prompt it answers. */
    private suspend fun requireRoomInTurn(conversationId: String, newest: List<MessageHead>) {
        if (TurnRoom(conversationRepository).isFull(conversationId, newest)) throw ConversationRefusedException.turnFull()
    }

    /** [requireRoomInTurn] for whoever may add to the conversation. */
    suspend fun requireRoomForReply(conversationId: String, customerId: String) =
        requireRoomInTurn(conversationId, newestMessages(conversationId, customerId))

    /**
     * Whether the engine may run and store a turn itself: it reads the whole conversation for it, so not in one that stores more than
     * [com.genflowly.config.ConversationLimits.turnBytes]. Refuses what [resolveWritableConversationId] does for want of room or
     * because it was deleted, and for a turn that answers a stored prompt ([toStoredPrompt]) what [requireRoomForReply] does. Another account's conversation that
     * [customerId] may not write to is refused (CONVERSATION_WRITE_FORBIDDEN); any other they have no role in is left to the engine,
     * which takes it only from the account that has its row.
     */
    suspend fun mayEngineRunTurn(conversationId: String, customerId: String, toStoredPrompt: Boolean): Boolean {
        val conversation = conversationRepository.getConversationById(conversationId, customerId)
        if (conversation == null || roleOn(conversationId, conversation, customerId)?.canEdit != true) {
            val anothers = conversationRepository.isAnotherAccounts(customerId, conversationId)
            if (anothers) throw writeForbidden(customerId, conversationId)
            return true
        }
        if (conversation.deleted) throw ConversationRefusedException.deleted()
        val newest = newestOf(conversationId, conversation.customerId)
        if (toStoredPrompt) requireRoomInTurn(conversationId, newest)
        return !conversationRepository.storesMoreThan(conversationId, conversationRepository.reads.limits.turnBytes)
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
    suspend fun getTurnResponses(conversationId: String, turnMessageId: String, customerId: String): List<Message> {
        val prompt = conversationRepository.getMessageHeads(conversationId, listOf(turnMessageId), usageOf = "").firstOrNull() ?: return emptyList()
        return conversationRepository.reads.gather(customerId, tooLarge = ConversationRefusedException::tooLarge) { room ->
            // A reply's number is above its prompt's, so nothing before the turn is read.
            val replies = newestMessages(conversationId, customerId).associateByTo(LinkedHashMap()) { it.messageId }
            conversationRepository.messageHeads(conversationId, usageOf = "", from = prompt.sequence).collect { replies[it.messageId] = it }
            replies.values.filter { it.role == MessageHead.ASSISTANT && it.previousMessageId == turnMessageId }
                .sortedWith(ChatMap.ORDER).map { it.messageId }.chunked(READ_BATCH)
                .flatMap { batch ->
                    val byId = conversationRepository.getMessagesToLearn(conversationId, batch).associateBy { it.messageId }
                    batch.mapNotNull { byId[it] }.onEach { room.take(HeapWeight.ofThread(listOf(it))) }
                }
        }
    }

    /**
     * Takes [memoryId] out of every learned-facts list in the conversation, so
     * a deleted memory doesn't come back under its reply. Returns how many
     * messages changed. Read on [customerId]'s share. A list that changed since it was
     * read is read again; @throws IllegalStateException when that goes on.
     */
    suspend fun removeLearnedFact(conversationId: String, memoryId: String, customerId: String): Int {
        var changed = 0
        repeat(LEARNED_FACTS_ATTEMPTS) {
            val refused = conversationRepository.getLearnedFactsNaming(conversationId, memoryId, customerId).count { (messageId, factsJson) ->
                val facts = runCatching {
                    webSourcesJsonParser.parseToJsonElement(factsJson) as? kotlinx.serialization.json.JsonArray
                }.getOrNull() ?: return@count false
                val kept = facts.filterNot {
                    (it as? kotlinx.serialization.json.JsonObject)?.get("memoryId")
                        ?.let { id -> (id as? kotlinx.serialization.json.JsonPrimitive)?.content } == memoryId
                }
                if (kept.size == facts.size) return@count false
                val stored = conversationRepository.setMessageLearnedFacts(
                    conversationId, messageId, kotlinx.serialization.json.JsonArray(kept).toString(), read = factsJson
                )
                if (stored) changed++
                !stored
            }
            if (refused == 0) return changed
        }
        error("The learned facts of conversation $conversationId kept changing")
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
        if (withholdBuildContent) conversationRepository.getConversationById(conversationId, callerCustomerId)?.requireContentReadable(true)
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

    /**
     * The thread that ends at [messageId] and [current] after it, as a model reads it (`getThreadMessage`), for an account that keeps no
     * snapshots: whole, or the latest turns that fit [threadRoom] and what [hasRoom] lets it hold ([ContextWindowBuilder]).
     */
    suspend fun getThread(
        conversationId: String, messageId: String?, current: Message?, threadRoom: ThreadRoom, hasRoom: (Message) -> Boolean = { true },
    ): ContextWindow = ContextWindowBuilder(
        loadMessage = ThreadReader(conversationRepository, conversationId)::message, hasRoom = hasRoom,
        loadBefore = { child -> conversationRepository.getThreadMessageBefore(conversationId, child) },
    ).build(messageId, current, ContextSettings(enabled = false), threadRoom)

    /** The end of a thread: how many messages it has, and the last few with only the start of their text. */
    class ThreadTail(val size: Int, val messages: List<Message>)

    /**
     * The thread that ends at [messageId], read on [customerId]'s share: all its messages are counted, without their content, and the
     * last [keep] read, with [maxChars] of their text and without logs, tools and sources.
     */
    suspend fun getThreadTail(conversationId: String, messageId: String, customerId: String, keep: Int, maxChars: Int): ThreadTail =
        conversationRepository.reads.gather(customerId, tooLarge = ConversationRefusedException::tooLarge) { room ->
            var size = 0
            val last = mutableListOf<String>()
            walkThread(conversationRepository, conversationId, messageId, room) { head -> if (size++ < keep) last += head.messageId }
            val kept = last.chunked(READ_BATCH).flatMap { batch ->
                conversationRepository.getMessagesToLearn(conversationId, batch).map { it.copy(text = it.text.take(maxChars)) }
            }.associateBy { it.messageId }
            ThreadTail(size, last.asReversed().mapNotNull { kept[it] })
        }

    /**
     * Refuses a prompt (GENERATION_MESSAGE_TOO_LONG) that takes more than a row of the table with everything stored beside it. Asked
     * before its conversation is made, so a refused first message leaves none behind.
     */
    fun requireStorable(prompt: Message, reserve: Long = ROW_RESERVE_BYTES) =
        requireInput(conversationRepository.storedBytes(prompt) <= LARGEST_ROW_BYTES - reserve, GenerationMessage.GENERATION_MESSAGE_TOO_LONG)

    /**
     * Stores [message] as the conversation's newest and returns its id. A prompt that repeats the newest turn's joins it, and is
     * refused (CONVERSATION_TURN_FULL) when that takes no more. Throws [ConversationRefusedException.deleted], with nothing
     * stored, when the conversation was deleted before or while the message was made (typically a
     * reply still generating): a prompt then reaches no model, and a reply leaves nothing behind. Any
     * other exception means that [message] is not stored; its usage is counted all the same.
     */
    suspend fun addMessageInConversation(
        message: Message
    ): String {
        // One that was let in has the ids of its place in the conversation since, which are part of what it left free.
        if (message.role == MessageHead.USER) requireStorable(message, reserve = ROW_RESERVE_BYTES / 2)
        val (owner, updateSequenceMessage, moves) = try {
            val owner = ownerToAddTo(message)
            val moves = number(message, owner ?: message.customerId)
            Triple(owner, message, moves)
        } catch (e: Exception) {
            conversationRepository.countUsage(message)
            throw e
        }
        currentCoroutineContext().ensureActive()
        // One step, whatever becomes of the request: a stored message its conversation doesn't know of reaches no Mac.
        withContext(NonCancellable) {
            try {
                conversationRepository.createMessage(updateSequenceMessage, owner = owner, moves = moves)
                if (!touchConversationForMessage(updateSequenceMessage, owner)) {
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
     * The owner of the conversation [message] is added to. Null when it can't be asked for a reply, which is paid for by then: whoever
     * stores it looks for its author's row first.
     */
    private suspend fun ownerToAddTo(message: Message): String? = try {
        ownerOf(message.conversationId, message.customerId)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        if (message.role != MessageHead.ASSISTANT) throw e
        logger.warn("The owner of reply ${message.messageId}'s conversation could not be read", e.redactedForLog())
        null
    }

    /**
     * Bumps the updatedAt of [owner]'s row, or of the author's while the owner isn't known, so the history sidebar orders by last
     * activity, and names the message on it so the next opening has it. Best-effort — never
     * fails the message write. Returns false only when the conversation is
     * known to be gone.
     */
    private suspend fun touchConversationForMessage(message: Message, owner: String?): Boolean {
        val vendors = message.aiConfig.map { it.aiVendor.name }.toSet()
        // A reply is news for the owner; their own message means they've read the rest. A
        // reply the user stopped isn't news: they were there, and it's saved after their read.
        // Anyone else's message stamps nothing.
        val row = owner ?: message.customerId
        val stamp = when {
            message.role == "assistant" && message.stopReason != "cancelled" -> ReadStamp.REPLIED
            message.customerId == row -> ReadStamp.READ
            else -> null
        }
        val touched = conversationRepository.touchConversation(row, message.conversationId, vendors, stamp, saved = message.messageId)
        return touched != TouchResult.NO_ROW || owner == null
    }

    /** The owner read the conversation; false for anyone else. */
    suspend fun markConversationRead(customerId: String, conversationId: String): Boolean =
        conversationRepository.markConversationRead(customerId, conversationId)

    /**
     * Gives [message] the number after the conversation's newest, whatever message it answers: replies of several vendors and a
     * regenerated one all answer the same. Two saved at the same moment may still get the same number; [ChatMap.ORDER] then decides.
     * A prompt follows a message of its conversation then ([parentOf]).
     * A reply is paid for by then, so it is never refused: when the end of the conversation can't be read, it is numbered by the messages
     * the row names and the one it answers.
     *
     * True when the message is stored already, before the newest ones, or that can't be told: what is kept of the old turns no longer holds.
     */
    private suspend fun number(message: Message, owner: String): Boolean {
        var isEndKnown = true
        var recent = emptyList<String>()
        val newest = try {
            recent = conversationRepository.getConversationHead(owner, message.conversationId).recentMessageIds
            conversationRepository.getNewestMessages(message.conversationId, recent)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (message.role != MessageHead.ASSISTANT) throw e
            isEndKnown = false
            logger.warn("Numbering reply ${message.messageId} by the messages its conversation's row names", e.redactedForLog())
            conversationRepository.getMessageHeads(message.conversationId, recent + listOfNotNull(message.previousMessageId?.ifBlank { null }), usageOf = "")
                .sortedWith(ChatMap.ORDER)
        }
        if (message.role == MessageHead.USER) message.previousMessageId = parentOf(message, newest)
        val latest = newest.lastOrNull() ?: return !isEndKnown
        if (message.role == MessageHead.USER && TurnRoom(conversationRepository).joins(message, newest)) requireRoomInTurn(message.conversationId, newest)
        message.sequence = latest.sequence + 1
        if (!isEndKnown) return true
        if (newest.size < NEWEST_MESSAGES || newest.any { it.messageId == message.messageId }) return false
        return try {
            conversationRepository.getMessageHeads(message.conversationId, listOf(message.messageId), usageOf = "").isNotEmpty()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("Could not ask whether message ${message.messageId} is stored already", e.redactedForLog())
            true
        }
    }

    /**
     * What [prompt] follows: the message it names or, when its conversation has no such message, the prompt which that would answer, as of
     * a reply that couldn't be saved, else its [newest] message, as without a name. Each model's request stores the same prompt, so one
     * that is there already keeps its place, and never follows itself or its own replies.
     */
    private suspend fun parentOf(prompt: Message, newest: List<MessageHead>): String? {
        val named = prompt.previousMessageId?.takeIf { it.isNotBlank() } ?: return prompt.previousMessageId
        if (newest.isEmpty()) return null
        if (newest.any { it.messageId == named }) return named
        val stored = conversationRepository.getMessageHeads(prompt.conversationId, listOf(named, prompt.messageId), usageOf = "")
        if (stored.any { it.messageId == named }) return named
        val copy = stored.firstOrNull { it.messageId == prompt.messageId }
        return if (copy != null && copy.previousMessageId != named) copy.previousMessageId
        else conversationRepository.findParent(prompt.conversationId, copy, named, newest)?.messageId
    }

    /** The conversation's newest message, as [customerId] adds to it or owns it. */
    suspend fun getLatestMessageId(conversationId: String, customerId: String): String? =
        newestMessages(conversationId, customerId).lastOrNull()?.messageId

    /**
     * Returns the user message of the turn currently being generated, if the
     * latest message in the conversation is a user message with the given
     * prompt text. Parallel per-vendor stream calls for the same turn must
     * attach to that message instead of each persisting its own copy —
     * otherwise history fragments into one request/response pair per vendor.
     */
    suspend fun findActiveTurnUserMessage(
        conversationId: String,
        customerId: String,
        promptText: String,
        attachmentIds: List<String> = emptyList(),
        toolResultsJson: String? = null
    ): Message? {
        val latest = newestMessages(conversationId, customerId).lastOrNull()?.takeIf { it.role == MessageHead.USER } ?: return null
        return getMessage(conversationId, latest.messageId)?.takeIf {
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
