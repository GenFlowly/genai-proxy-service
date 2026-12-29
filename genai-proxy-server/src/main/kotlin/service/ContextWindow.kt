package com.genflowly.service

import com.genflowly.messages.ConversationRefusedException
import com.genflowly.models.ContextSettings
import com.genflowly.models.Message
import com.genflowly.models.isImageAttachmentMediaType
import com.genflowly.models.isPdfAttachmentMediaType
import com.genflowly.models.retrieval.ConversationMessage
import com.genflowly.models.retrieval.toConversationMessage
import com.genflowly.providers.ContextWindowPayload
import com.genflowly.providers.TurnIdsPayload
import com.genflowly.repository.ContextSnapshot
import com.genflowly.repository.MOST_GAPS
import com.genflowly.repository.TurnIds

/** How big a message is in the context budget: characters ÷ 4, images and PDFs at fixed sizes. */
object ContextEstimate {
    /** An image at the size vendors bill a typical photo or screenshot. */
    const val IMAGE_TOKENS = 1_600
    /** A PDF of an earlier turn is replayed as a short note, not read again. */
    const val HISTORY_FILE_TOKENS = 80
    /** A PDF sent with the current message is read in full. */
    const val CURRENT_FILE_TOKENS = 25_000
    /** Role markers and framing each message adds. */
    const val MESSAGE_OVERHEAD_TOKENS = 8
    /** What the prompt carries besides the thread: harness, tool specs, recalled memories. */
    const val TOOLS_AND_MEMORY_RESERVE_TOKENS = 8_000

    fun of(message: Message, current: Boolean = false): Int {
        val chars = message.text.length + (message.toolCallsJson?.length ?: 0) + (message.toolResultsJson?.length ?: 0)
        val images = message.attachments.count { isImageAttachmentMediaType(it.mediaType) }
        val files = message.attachments.count { isPdfAttachmentMediaType(it.mediaType) }
        return estimateTokens(chars) + MESSAGE_OVERHEAD_TOKENS + images * IMAGE_TOKENS +
            files * (if (current) CURRENT_FILE_TOKENS else HISTORY_FILE_TOKENS)
    }

    /**
     * B: what the thread may fill of [maxInputTokens] once the reply's
     * [maxOutputTokens], the system prompt, the tools and memories and the
     * snapshot block itself are set aside. Null when the window is unknown.
     */
    fun budget(
        maxInputTokens: Int?,
        maxOutputTokens: Int,
        systemPrompt: String,
        snapshotCapTokens: Int,
        /** A deployment's ceiling on B (see AppConfig.contextBudgetTokenCap). */
        cap: Int? = null,
    ): Int? {
        val fromWindow = maxInputTokens?.takeIf { it > 0 }?.let { window ->
            window - maxOutputTokens - estimateTokens(systemPrompt.length) - TOOLS_AND_MEMORY_RESERVE_TOKENS - snapshotCapTokens
        }
        return listOfNotNull(fromWindow, cap).minOrNull()
    }

    /** The most the model reads of a thread: its input window less the system prompt, the tools and the memories. Null when the window is unknown. */
    fun largest(maxInputTokens: Int?, systemPrompt: String): Int? = maxInputTokens?.takeIf { it > 0 }
        ?.let { it - estimateTokens(systemPrompt.length) - TOOLS_AND_MEMORY_RESERVE_TOKENS }

    /**
     * The part of a new message that is sure to reach the model: its text,
     * tool results and images. A PDF's size is only known once it is read,
     * so it never counts toward refusing a message.
     */
    fun measurable(text: String, toolResultsJson: String?, imageCount: Int): Int =
        estimateTokens(text.length + (toolResultsJson?.length ?: 0)) + imageCount * IMAGE_TOKENS
}

/**
 * How long a thread may be, in tokens; both null when the model's window is unknown.
 * [budget] is B ([ContextEstimate.budget]): what snapshots are pinned by, and what is left of a thread that is cut.
 * [largest] ([ContextEstimate.largest]): only a thread longer than this is cut.
 */
data class ThreadRoom(val budget: Int?, val largest: Int?) {
    companion object {
        val UNKNOWN = ThreadRoom(null, null)
    }
}

/**
 * The thread one turn sends: the messages kept verbatim (oldest first,
 * ending with the current message) behind an optional pinned snapshot, and
 * what the walk learned on the way for the snapshot fold.
 */
data class ContextWindow(
    val messages: List<Message>,
    val pinned: ContextSnapshot? = null,
    /** What opens the first verbatim user turn: the pinned snapshot rendered, or [LeftOutNote] when older turns are missing without one. */
    val block: String? = null,
    /** The reply's T-number the current message continues from; null when older turns were left out uncounted. */
    val lastTurn: Int? = null,
    /** Completed turns on the branch since its newest snapshot (with none, all the walk read). */
    val turnsSinceSnapshot: Int = 0,
    /** Every message the walk read, by id, so the fold reads none of them again. */
    val read: Map<String, Message> = emptyMap(),
    /** The turns between the pinned snapshot and [messages], oldest first, that the model has no room for. */
    val leftOut: List<Message> = emptyList(),
    /** Whether [messages] begin later than the thread and nothing in the prompt stands for the turns before. */
    val isCut: Boolean = false,
) {
    /** The thread as the retrieval server replays it for [viewer]'s turn. */
    fun history(viewer: String? = null): List<ConversationMessage> {
        val replayed = messages.map { it.toConversationMessage(viewer) }
        val block = block ?: return replayed
        val first = replayed.indexOfFirst { it.role == "user" }.takeIf { it >= 0 } ?: return replayed
        return replayed.mapIndexed { index, message ->
            if (index == first) message.copy(content = "$block\n\n${message.content}") else message
        }
    }

    /** [messages] with [LeftOutNote.TEXT] before the first prompt when older turns are missing, for a model that is sent only texts. */
    fun texts(): List<Message> {
        val first = messages.indexOfFirst { it.role == "user" }.takeIf { it >= 0 && isCut } ?: return messages
        return messages.mapIndexed { index, message -> if (index == first) message.copy(text = "${LeftOutNote.TEXT}\n\n${message.text}") else message }
    }

    /** The assistant replies already in the prompt, and the messages they were forked from. */
    fun excludedMessageIds(): List<String> = messages
        .filter { it.role == "assistant" }
        .flatMap { listOfNotNull(it.messageId, it.forkedFromMessageId) }
        .distinct()

    /** T-number → messages of every turn from the first to the newest; empty with no pin. */
    fun turnIds(): Map<Int, TurnIds> {
        val snapshot = pinned ?: return emptyMap()
        val later = turnsOf(leftOut + messages, firstTurn = snapshot.turn + 1)
        return snapshot.turns + later.associate { it.number to TurnIds(it.userMessageId, it.reply.messageId) }
    }

    /** The customers who wrote the turns [turnIds] names. */
    fun authors(): Set<String> = (pinned?.authors.orEmpty() + (leftOut + messages).map { it.customerId }).toSet()

    /** What the retrieval server is told of this thread; null when there is nothing earlier in it. */
    fun payload(conversationId: String): ContextWindowPayload? {
        val excluded = excludedMessageIds()
        val turns = turnIds()
        if (conversationId.isBlank() || (excluded.isEmpty() && turns.isEmpty())) return null
        return ContextWindowPayload(
            conversation_id = conversationId,
            exclude_message_ids = excluded,
            turns = turns.entries.sortedBy { it.key }.associate { (t, ids) -> t.toString() to TurnIdsPayload(ids.user, ids.reply) },
            authors = if (pinned != null) authors().sorted() else emptyList(),
            pinned_turn = pinned?.turn,
        )
    }
}

/** One completed turn of a branch: the messages since the previous reply, ending with [reply]. */
data class BranchTurn(val number: Int, val messages: List<Message>) {
    val reply: Message get() = messages.last()
    /** The message the reply answers (its previousMessageId), else the turn's first message. */
    val userMessageId: String get() = reply.previousMessageId?.takeIf { id -> messages.any { it.messageId == id } }
        ?: messages.first().messageId
    val user: Message? get() = messages.lastOrNull { it.role == "user" }
}

/**
 * Splits a chain (oldest first) into completed turns numbered from
 * [firstTurn]: each ends at an assistant reply. Messages after the last
 * reply (the current message) belong to no completed turn.
 */
fun turnsOf(chain: List<Message>, firstTurn: Int = 1): List<BranchTurn> {
    val turns = mutableListOf<BranchTurn>()
    var pending = mutableListOf<Message>()
    for (message in chain) {
        pending.add(message)
        if (message.role == "assistant") {
            turns.add(BranchTurn(firstTurn + turns.size, pending))
            pending = mutableListOf()
        }
    }
    return turns
}

/**
 * Builds a turn's thread within the model's budget B (§1d of the context
 * plan). Walking back from the reply the turn continues from, it adds up the
 * estimate E of everything after each point; the candidates are the replies
 * with a snapshot at least C completed turns back, and the pin is the oldest
 * candidate whose later turns fit in summarizeAt · B. No pin when the whole
 * thread fits, as before snapshots. The rule is stateless and E only grows,
 * so the pin moves at most once per C turns and the block stays
 * byte-identical in between. The walk stops at the pin, so a turn reads
 * about one window of messages however long the conversation is. A pinned
 * snapshot that can't be read gives way to the next older one.
 *
 * A thread with nothing to pin goes out whole while the model takes it
 * ([ThreadRoom.largest]), and so do the turns after the pin. What it doesn't
 * take, or what the server may not hold, is sent without its oldest turns:
 * the latest that fit B stay ([firstKept]), so there is room for the reply,
 * and the prompt says that the others are missing.
 */
class ContextWindowBuilder(
    private val loadMessage: suspend (String) -> Message?,
    private val loadSnapshot: suspend (String) -> ContextSnapshot? = { null },
    /** Counts a message that was read; false when there is no room to hold it. */
    private val hasRoom: (Message) -> Boolean = { true },
    /** The newest message before one whose parent isn't stored: the thread goes on from there. */
    private val loadBefore: suspend (Message) -> Message? = { null },
) {
    suspend fun build(
        previousMessageId: String?,
        /** The message the thread is sent for; null when none is written yet (a voice session). */
        current: Message?,
        settings: ContextSettings,
        /** With no B, nothing is pinned. */
        threadRoom: ThreadRoom,
    ): ContextWindow {
        if (previousMessageId.isNullOrBlank()) return ContextWindow(listOfNotNull(current), lastTurn = 0)
        val most = threadRoom.budget?.takeIf { it > 0 }?.toLong()
        val largest = threadRoom.largest?.takeIf { it > 0 }?.toLong() ?: Long.MAX_VALUE
        val pinning = settings.enabled && most != null
        val threshold = if (most != null) most * settings.summarizeAtPercent / 100 else Long.MAX_VALUE
        val minTurnsAfter = settings.turnsPerSnapshot

        // Newest first; completedAt[i] counts the completed turns after walked[i], sizeTo[i] is the thread that begins with walked[i].
        val walked = mutableListOf<Message>()
        val seen = HashSet<String>().apply { current?.let { add(it.messageId) } }
        val completedAt = mutableListOf<Int>()
        val sizeTo = mutableListOf<Long>()
        // How many of walked stay when the thread has to be cut: as many as fit B, and the calls that tool results answer.
        var kept = 0
        var estimate = current?.let { ContextEstimate.of(it, current = true).toLong() } ?: 0L
        var completed = 0
        var turnsSinceSnapshot: Int? = null
        var fitting: Int? = null
        var fallback: Int? = null
        var nextId: String? = previousMessageId
        // An older message is more than the model takes; the walk goes on for a snapshot only.
        var isCut = false
        var hasNoRoom = false
        // Tool results without the call they answer are no thread a vendor takes.
        var isAnswering = current?.toolResultsJson != null
        var gaps = 0

        /** The next older message; null at the branch's start and where the walk ends. */
        suspend fun step(): Message? {
            if (hasNoRoom || isCut && (!pinning || completed >= SNAPSHOT_WITHIN * minTurnsAfter)) return null
            val id = nextId?.takeIf { it.isNotBlank() } ?: return null
            if (id in seen) return null
            val message = loadMessage(id)
                ?: (walked.lastOrNull() ?: current)?.takeIf { gaps++ < MOST_GAPS }?.let { loadBefore(it) }?.takeIf { it.messageId !in seen }
                ?: return null
            seen.add(message.messageId)
            if (!hasRoom(message)) {
                if (isAnswering) throw ConversationRefusedException.tooLarge()
                hasNoRoom = true
                isCut = true
                return null
            }
            walked.add(message)
            completedAt.add(completed)
            if (message.role == "assistant") completed++
            nextId = message.previousMessageId
            estimate += ContextEstimate.of(message)
            sizeTo.add(estimate)
            if (estimate > largest && !isAnswering) isCut = true
            if (!isCut && (isAnswering || most == null || estimate <= most)) kept = walked.size
            if (message.beginsTurn) isAnswering = false
            return message
        }

        while (true) {
            val before = estimate
            val message = step() ?: break
            val index = walked.lastIndex
            if (message.role == "assistant" && message.contextSnapshot) {
                val after = completedAt[index]
                if (turnsSinceSnapshot == null) turnsSinceSnapshot = after
                if (pinning && after >= minTurnsAfter) {
                    if (before <= threshold) {
                        fitting = index
                    } else if (fitting == null) {
                        fallback = index
                        break
                    }
                }
            }
            if (pinning && estimate > threshold && fitting != null) break
        }

        var pinIndex = if (pinning && (isCut || estimate > threshold)) fitting ?: fallback else null
        while (pinIndex != null) {
            val reply = walked[pinIndex]
            val snapshot = runCatching { loadSnapshot(reply.messageId) }.getOrNull()
                ?.takeIf { it.replyId == reply.messageId && it.turn > 0 }
            if (snapshot != null) {
                val lastTurn = snapshot.turn + completedAt[pinIndex]
                fun blockFrom(first: Int) = SnapshotRenderer.render(snapshot.doc, snapshot.turn, nextTurn = lastTurn - completedAt[first] + 1)
                val whole = blockFrom(pinIndex)
                val afterPin = if (pinIndex > 0) sizeTo[pinIndex - 1] else 0
                val fits = afterPin + estimateTokens(whole.length) <= largest
                val sent = if (fits) pinIndex else firstKept(walked, sizeTo.subList(0, minOf(kept, pinIndex))) + 1
                return ContextWindow(
                    messages = walked.subList(0, sent).reversed() + listOfNotNull(current),
                    pinned = snapshot,
                    leftOut = walked.subList(sent, pinIndex).reversed(),
                    block = if (sent == pinIndex) whole else blockFrom(sent),
                    lastTurn = lastTurn,
                    turnsSinceSnapshot = turnsSinceSnapshot ?: completed,
                    read = walked.associateBy { it.messageId },
                )
            }
            pinIndex = olderSnapshotReply(walked, pinIndex) { step() }
        }

        // Nothing pinned: the whole branch, or as much of its end as fits.
        while (!isCut && step() != null) Unit
        val sent = if (isCut) walked.subList(0, firstKept(walked, sizeTo.subList(0, kept)) + 1) else walked
        return ContextWindow(
            messages = sent.reversed() + listOfNotNull(current),
            block = LeftOutNote.WITH_SEARCH.takeIf { isCut },
            isCut = isCut,
            lastTurn = completed.takeIf { !isCut },
            turnsSinceSnapshot = turnsSinceSnapshot ?: completed,
            read = walked.associateBy { it.messageId },
        )
    }

    /**
     * Where in [walked], newest first, a thread that was cut begins, given the sizes of what fits ([sizeTo]): at a prompt, so turns stay
     * whole; -1 when no turn fits. Vendors bill the start of a prompt they have seen before at a fraction, so the place has to stay while
     * the conversation grows: among the prompts in the oldest quarter of what fits it is the one whose number divides by the largest
     * power of two.
     */
    private fun firstKept(walked: List<Message>, sizeTo: List<Long>): Int {
        val prompts = sizeTo.indices.filter { walked[it].beginsTurn && walked.getOrNull(it + 1)?.role != "user" }
        val oldest = prompts.filter { sizeTo[it] >= sizeTo.last() * 3 / 4 }.ifEmpty { prompts.takeLast(1) }
        return oldest.maxWithOrNull(compareBy({ (walked[it].sequence ?: 1).countTrailingZeroBits() }, { it })) ?: -1
    }

    private val Message.beginsTurn: Boolean get() = role == "user" && toolResultsJson == null

    private companion object {
        /** How many times C turns back a snapshot is looked for once the thread is too long: one is made every C turns, and one can fail. */
        const val SNAPSHOT_WITHIN = 3
    }

    /** The next reply older than [from] that has a snapshot, walking further back when needed. */
    private suspend fun olderSnapshotReply(walked: List<Message>, from: Int, step: suspend () -> Message?): Int? {
        for (index in from + 1 until walked.size) {
            if (walked[index].role == "assistant" && walked[index].contextSnapshot) return index
        }
        while (true) {
            val message = step() ?: return null
            if (message.role == "assistant" && message.contextSnapshot) return walked.lastIndex
        }
    }
}
