package com.genflowly.repository

import com.genflowly.models.AIVendor
import com.genflowly.service.MessageIds

/** How many messages that aren't stored a thread goes over, since each is looked for in its conversation. More than one is rare: a reply that couldn't be saved. */
internal const val MOST_GAPS = 8

/**
 * What a message of a chat follows when the one it names, [named], isn't stored: the prompt that it answered, since a reply's id comes
 * from its prompt's; and when that isn't found either, or the id isn't of that chat, the newest message before [child]. [child] is null
 * for a prompt that isn't stored yet: the newest of all then. The engine has the same rule (`items/messages.py`, `Parents`); both are
 * held to `chat_parents.json` in its tests.
 *
 * Takes the chat's messages one by one, in any order ([offer]), and keeps only the prompts and the newest one.
 */
internal class MissingParent(private val child: MessageHead?, private val named: String?) {
    private var newest: MessageHead? = null
    private val prompts = LinkedHashMap<String, MessageHead>()
    private val vendors = AIVendor.entries.toMutableSet()

    private val saved = instantOf(child?.createdAt)

    // 0 is also the number of a prompt that an earlier release stored after a message that isn't there: its time tells its place.
    private val byNumber = child == null || child.sequence > 0
    private val order = if (byNumber) MessageHead.ORDER else compareBy<MessageHead> { instantOf(it.createdAt) }.then(MessageHead.ORDER)

    fun offer(head: MessageHead) {
        head.vendor?.let { vendors += AIVendor.of(it) }
        if (head.role == MessageHead.USER) prompts[head.messageId] = head
        val isBefore = when {
            child == null -> true
            byNumber -> head.sequence < child.sequence
            else -> instantOf(head.createdAt) < saved
        }
        if (isBefore && newest.let { it == null || order.compare(it, head) < 0 }) newest = head
    }

    /** The prompt whose reply is missing. */
    val prompt: MessageHead?
        get() = named?.let { id -> prompts.values.firstOrNull { prompt -> vendors.any { MessageIds.responseMessageId(prompt.messageId, it) == id } } }

    val found: MessageHead? get() = prompt ?: newest
}

/** What each message among [messages], a whole chat, follows. */
internal class ChatParents(private val messages: Collection<MessageHead>) {
    private val byId by lazy { messages.associateBy { it.messageId } }

    /** The message that [child] follows; null at the start of a branch. */
    fun of(child: MessageHead): MessageHead? = child.previousMessageId?.let { byId[it] ?: before(child) }

    /** The same when the message that [child] names isn't stored; for null, a prompt that isn't stored yet and names [named]. */
    fun before(child: MessageHead?, named: String? = child?.previousMessageId): MessageHead? =
        MissingParent(child, named).also { messages.forEach(it::offer) }.found
}
