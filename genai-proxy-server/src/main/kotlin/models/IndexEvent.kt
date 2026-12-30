package com.genflowly.models

import com.genflowly.DynamoDBConstants
import java.time.Instant
import java.time.temporal.ChronoUnit
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** What the index is told of; [wire] is its name in a message. */
enum class IndexEventType(val wire: String) {
    UPSERT("upsert"),
    DELETE("delete"),
    DELETE_VECTORS("delete-vectors"),
    DELETE_CUSTOMER("delete-customer"),
    QUEUE_MISSING("queue-missing"),
    /** Every item of the customer, or of one kind, is looked at again: a customer's own request ([com.genflowly.service.OlderItems]) or an admin's. */
    REINDEX("reindex"),
}

enum class IndexKind(val wire: String) { CONVERSATION("conversation"), MEMORY("memory"), INSTRUCTION("instruction"), PART("part") }

/**
 * One message of the index-events queue (encoding-server/services/index_events.py): where the indexer is to look, in ids
 * only. It reads the record itself, so an event that comes late, twice or out of order leaves the index as the records are.
 */
data class IndexEvent(
    val type: IndexEventType,
    val customerId: String,
    val kind: IndexKind? = null,
    val itemKey: String? = null,
    val parentKey: String? = null,
    val occurredAt: Instant,
) {
    /** What it is about; a later event about the same says all that an earlier one does. */
    val subject: String get() = listOf(type.wire, kind?.wire.orEmpty(), parentKey.orEmpty(), itemKey.orEmpty()).joinToString("|", transform = ::escaped)

    /** Whether it has the index forget something; no later event would make up for one that is lost. */
    val removes: Boolean get() = when (type) {
        IndexEventType.DELETE, IndexEventType.DELETE_VECTORS, IndexEventType.DELETE_CUSTOMER -> true
        IndexEventType.UPSERT, IndexEventType.QUEUE_MISSING, IndexEventType.REINDEX -> false
    }

    /** Whether the indexer takes it: what it refuses could never have been indexed either. */
    val isValid: Boolean get() = CUSTOMER_ID.matches(customerId) && customerId != DynamoDBConstants.SYSTEM_GRAPH_OWNER &&
        listOfNotNull(itemKey, parentKey).all(::isKey)

    /** The queue's fair share is the customer's, but all reindexes have one together, so they never hold a save up. */
    val group: String get() = if (type == IndexEventType.REINDEX) type.wire else customerId

    fun toJson(): String = buildJsonObject {
        put("v", VERSION)
        put("event", type.wire)
        put("customerId", customerId)
        kind?.let { put("kind", it.wire) }
        itemKey?.let { put("itemKey", it) }
        parentKey?.let { put("parentKey", it) }
        put("occurredAt", microseconds(occurredAt).toString())
    }.toString()

    companion object {
        private const val VERSION = 1
        private const val MAX_KEY_BYTES = 1024
        private val CUSTOMER_ID = Regex("^[A-Za-z0-9-]{1,64}$")

        /** A time as fine as the indexer keeps it. */
        fun microseconds(at: Instant): Instant = at.truncatedTo(ChronoUnit.MICROS)

        fun savedExchange(owner: String, conversationId: String, replyId: String, at: Instant) =
            IndexEvent(IndexEventType.UPSERT, owner, IndexKind.CONVERSATION, replyId, conversationId, at)

        fun deletedConversation(owner: String, conversationId: String, at: Instant) =
            IndexEvent(IndexEventType.DELETE, owner, IndexKind.CONVERSATION, parentKey = conversationId, occurredAt = at)

        fun saved(owner: String, kind: IndexKind, itemKey: String, at: Instant) = IndexEvent(IndexEventType.UPSERT, owner, kind, itemKey, occurredAt = at)

        fun deleted(owner: String, kind: IndexKind, itemKey: String, at: Instant) = IndexEvent(IndexEventType.DELETE, owner, kind, itemKey, occurredAt = at)

        /** The event whose [subject] this is; null for one this server doesn't know. */
        fun of(customerId: String, subject: String, occurredAt: Instant): IndexEvent? {
            val (type, kind, parentKey, itemKey) = subject.split('|').takeIf { it.size == 4 }?.map(::unescaped) ?: return null
            return IndexEvent(
                type = IndexEventType.entries.find { it.wire == type } ?: return null,
                customerId = customerId,
                kind = if (kind.isEmpty()) null else IndexKind.entries.find { it.wire == kind } ?: return null,
                itemKey = itemKey.ifEmpty { null },
                parentKey = parentKey.ifEmpty { null },
                occurredAt = occurredAt,
            )
        }

        private fun escaped(part: String) = part.replace("%", "%25").replace("|", "%7C")

        private fun unescaped(part: String) = part.replace("%7C", "|").replace("%25", "%")

        private fun isKey(key: String): Boolean =
            key.isNotEmpty() && '\u0000' !in key && key.toByteArray().size <= MAX_KEY_BYTES && Charsets.UTF_8.newEncoder().canEncode(key)
    }
}
