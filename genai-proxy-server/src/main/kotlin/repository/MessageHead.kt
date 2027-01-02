package com.genflowly.repository

import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.ModelCostShare
import java.time.Instant
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * One message of a chat without its content: where it stands, who wrote it, and what it cost its author. [usage] is
 * there only on a reply of the customer the heads were read for. [vendor] is the one that answers, on a prompt the first one asked.
 */
class MessageHead(
    val messageId: String,
    val sequence: Int,
    val createdAt: String?,
    val role: String,
    val author: String,
    val previousMessageId: String?,
    val instructionId: String?,
    val instructionVersion: String?,
    val usage: ReplyUsage?,
    val vendor: String? = null,
) {
    fun withoutUsage(): MessageHead =
        if (usage == null) this else MessageHead(messageId, sequence, createdAt, role, author, previousMessageId, instructionId, instructionVersion, null, vendor)

    companion object {
        /** What a head is made of; the message index has exactly these ([com.genflowly.DynamoDBConstants.MESSAGE_SEQUENCE_GSI_KEY]). */
        val ATTRIBUTES = listOf(
            "messageId", "sequence", "createdAt", "role", "customerId", "previousMessageId", "instructionId", "instructionVersion", "aiConfig",
            "inputTokens", "outputTokens", "totalTokens", "tokensReadFromCache", "reasoningTokens", "costUsd", "reasoningCostUsd", "usageByModelJson",
        )

        /** Its usage is read only on [usageOf]'s replies, on everyone's for null. Null for a row no answer shows, as `ConversationRepository.itemToMessage`: one without a number, a role, an author or an `aiConfig`. */
        fun of(row: Map<String, AttributeValue>, usageOf: String?): MessageHead? {
            val role = row["role"]?.s() ?: return null
            val author = row["customerId"]?.s() ?: return null
            if (row["aiConfig"] == null) return null
            return MessageHead(
                messageId = row["messageId"]?.s() ?: return null,
                sequence = row["sequence"]?.n()?.toIntOrNull() ?: return null,
                createdAt = row["createdAt"]?.s(),
                role = role,
                author = author,
                previousMessageId = row["previousMessageId"]?.s()?.takeIf { it.isNotBlank() },
                instructionId = row["instructionId"]?.s()?.takeIf { it.isNotBlank() },
                instructionVersion = row["instructionVersion"]?.s()?.takeIf { it.isNotBlank() },
                usage = if (role == ASSISTANT && (usageOf == null || author == usageOf)) ReplyUsage.of(row) else null,
                vendor = vendorOf(row),
            )
        }

        fun of(message: Message, usageOf: String?) = MessageHead(
            messageId = message.messageId,
            sequence = message.sequence ?: 0,
            createdAt = message.createdAt,
            role = message.role,
            author = message.customerId,
            previousMessageId = message.previousMessageId?.takeIf { it.isNotBlank() },
            instructionId = message.instructionId,
            instructionVersion = message.instructionVersion,
            usage = if (message.role == ASSISTANT && (usageOf == null || message.customerId == usageOf)) ReplyUsage.of(message) else null,
            vendor = message.aiConfig.firstOrNull()?.aiVendor?.name,
        )

        const val USER = "user"
        const val ASSISTANT = "assistant"

        val ORDER: Comparator<MessageHead> = chatOrder({ it.sequence }, { it.createdAt }, { it.messageId })
    }
}

/** What one reply cost: its own totals, and [shares] when it ran on more than one model. */
class ReplyUsage(
    val vendor: String?,
    val inputTokens: Int?,
    val outputTokens: Int?,
    val totalTokens: Int?,
    val tokensReadFromCache: Int?,
    val reasoningTokens: Int?,
    val costUsd: Double?,
    val reasoningCostUsd: Double?,
    val shares: List<ModelCostShare>,
) {
    /** False for a reply that never reported any, such as one that failed. */
    val isKnown: Boolean get() = inputTokens != null || outputTokens != null || totalTokens != null || costUsd != null

    companion object {
        fun of(row: Map<String, AttributeValue>) = ReplyUsage(
            vendor = vendorOf(row),
            inputTokens = row["inputTokens"]?.n()?.toIntOrNull(),
            outputTokens = row["outputTokens"]?.n()?.toIntOrNull(),
            totalTokens = row["totalTokens"]?.n()?.toIntOrNull(),
            tokensReadFromCache = row["tokensReadFromCache"]?.n()?.toIntOrNull(),
            reasoningTokens = row["reasoningTokens"]?.n()?.toIntOrNull(),
            costUsd = row["costUsd"]?.n()?.toDoubleOrNull(),
            reasoningCostUsd = row["reasoningCostUsd"]?.n()?.toDoubleOrNull(),
            shares = storedShares(row).map { it.copy(aiVendor = AIVendor.of(it.aiVendor).name) },
        )

        fun of(message: Message) = ReplyUsage(
            vendor = message.aiConfig.firstOrNull()?.aiVendor?.name,
            inputTokens = message.inputTokens,
            outputTokens = message.outputTokens,
            totalTokens = message.totalTokens,
            tokensReadFromCache = message.tokensReadFromCache,
            reasoningTokens = message.reasoningTokens,
            costUsd = message.costUsd,
            reasoningCostUsd = message.reasoningCostUsd,
            shares = message.costShares().orEmpty(),
        )
    }
}

private fun vendorOf(row: Map<String, AttributeValue>): String? =
    row["aiConfig"]?.l()?.firstOrNull()?.m()?.get("aiVendor")?.s()?.let { AIVendor.of(it).name }

/** A reply's per-model shares as its message row stores them: compact JSON, zeros and nulls left out. */
internal val usageSharesJson = Json { ignoreUnknownKeys = true }

/** The per-model shares of a message row; none when it has none, or none that can be read. */
internal fun storedShares(row: Map<String, AttributeValue>): List<ModelCostShare> =
    row["usageByModelJson"]?.s()?.let { runCatching { usageSharesJson.decodeFromString<List<ModelCostShare>>(it) }.getOrNull() }.orEmpty()

/**
 * The order of a chat's messages everywhere: their numbers, and where two have the same one, which was saved first, then the
 * id. Replies saved at the same moment, and rows from before numbers were unique, share theirs.
 */
internal fun <T> chatOrder(sequence: (T) -> Int, createdAt: (T) -> String?, messageId: (T) -> String): Comparator<T> =
    compareBy(sequence, { instantOf(createdAt(it)) }, messageId)

/** An ISO time with or without an offset; the first of all times when there is none to read. */
internal fun instantOf(time: String?): Instant =
    time?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: Instant.MIN

/**
 * A message as its conversation's row names it ([com.genflowly.DynamoDBConstants.RECENT_MESSAGES_KEY]). The engine writes
 * the same form (`hosts/cloud/turn_store.py`).
 */
internal data class RecentMessage(val savedAtMs: Long, val messageId: String) {
    fun encode(): String = "$savedAtMs$DELIM$messageId"

    companion object {
        private const val DELIM = "\u001F"
        /** How many a row keeps when it drops the older ones, which it does once it names more than [MOST]. */
        const val KEPT = 16
        const val MOST = 32
        /** The message index may not list a message this young: a burst of them all stay named, up to [MOST_YOUNG]. */
        const val YOUNG_MS = 10_000L
        const val MOST_YOUNG = 200

        fun decode(entry: String): RecentMessage? {
            val at = entry.substringBefore(DELIM, "").toLongOrNull() ?: return null
            return RecentMessage(at, entry.substringAfter(DELIM)).takeIf { it.messageId.isNotEmpty() }
        }

        /** The entries to drop at [nowMs] so the newest [KEPT] stay and the young ones, and any that can't be read; none while there are at most [MOST]. */
        fun surplus(entries: Collection<String>, nowMs: Long = System.currentTimeMillis()): List<String> {
            if (entries.size <= MOST) return emptyList()
            return entries.map { it to (decode(it)?.savedAtMs ?: 0) }.sortedByDescending { it.second }
                .filterIndexed { place, (_, savedAt) -> place >= MOST_YOUNG || place >= KEPT && savedAt < nowMs - YOUNG_MS }.map { it.first }
        }
    }
}
