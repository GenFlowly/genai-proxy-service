package com.genflowly.repository

/** How many messages that aren't stored a thread goes over, since each is looked for in its conversation. More than one is rare: a reply that couldn't be saved. */
internal const val MOST_GAPS = 8

/**
 * What a message of a chat follows when the one it names isn't stored, as a reply that couldn't be saved, or isn't of that chat: the
 * newest message before it, and for a prompt that isn't stored yet the newest of all. The engine has the same rule
 * (`items/messages.py`, `Parents`); both are held to `chat_parents.json` in its tests.
 *
 * Takes the messages one by one ([offer]) and keeps no more than what is [found].
 */
internal class NewestBefore(private val child: MessageHead?) {
    var found: MessageHead? = null
        private set

    private val saved = instantOf(child?.createdAt)

    // 0 is also the number of a prompt that an earlier release stored after a message that isn't there: its time tells its place.
    private val byNumber = child == null || child.sequence > 0
    private val order = if (byNumber) MessageHead.ORDER else compareBy<MessageHead> { instantOf(it.createdAt) }.then(MessageHead.ORDER)

    fun offer(head: MessageHead) {
        val isBefore = when {
            child == null -> true
            byNumber -> head.sequence < child.sequence
            else -> instantOf(head.createdAt) < saved
        }
        if (isBefore && found.let { it == null || order.compare(it, head) < 0 }) found = head
    }
}

/** What each message among [messages], a whole chat or the end of one, follows. */
internal class ChatParents(private val messages: Collection<MessageHead>) {
    private val byId by lazy { messages.associateBy { it.messageId } }

    /** The message that [child] follows; null at the start of a branch. */
    fun of(child: MessageHead): MessageHead? = child.previousMessageId?.let { byId[it] ?: before(child) }

    /** The newest message before [child], or of all when it is null. */
    fun before(child: MessageHead?): MessageHead? = NewestBefore(child).also { messages.forEach(it::offer) }.found
}
