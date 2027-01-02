package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOT_FLAG
import com.genflowly.config.IndexWrite
import com.genflowly.config.indexed
import com.genflowly.config.ConversationReads
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.utils.HeapWeight
import com.genflowly.DynamoDBConstants.ARCHIVED_AT_KEY
import com.genflowly.DynamoDBConstants.BUILD_CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_BUILD_UPDATED_GSI_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_CUSTOMER_UPDATED_GSI_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_GSI_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_PINNED_GSI_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_PROJECT_GSI_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_SYNC_GSI_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_AGENT_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.LAST_READ_AT_KEY
import com.genflowly.DynamoDBConstants.LAST_REPLY_AT_KEY
import com.genflowly.DynamoDBConstants.MESSAGE_ID_SORT_KEY
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.PARENT_CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.PENDING_RUNS_KEY
import com.genflowly.DynamoDBConstants.PINNED_AT_KEY
import com.genflowly.DynamoDBConstants.PIN_UPDATED_AT_KEY
import com.genflowly.DynamoDBConstants.PROJECT_ID_KEY
import com.genflowly.DynamoDBConstants.RECENT_MESSAGES_KEY
import com.genflowly.DynamoDBConstants.SPACE_KEY
import com.genflowly.DynamoDBConstants.SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.SYNC_UPDATED_AT_KEY
import com.genflowly.DynamoDBConstants.VENDORS_KEY
import com.genflowly.models.api.ConversationSummary
import com.genflowly.models.api.GetCustomerConversationsResponse
import com.genflowly.models.api.GetPinnedConversationsResponse
import com.genflowly.observability.Metrics
import com.genflowly.utils.TtlCache
import com.genflowly.utils.redactedForLog
import java.time.Duration
import java.time.Instant
import java.time.temporal.ChronoUnit
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.count
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.Space
import com.genflowly.models.retrieval.forThread
import com.genflowly.models.toCostShare
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.ConditionCheck
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.KeysAndAttributes
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnConsumedCapacity
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.ReturnValuesOnConditionCheckFailure
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import software.amazon.awssdk.services.dynamodb.model.WriteRequest

/** The condition for a conversation that exists and wasn't deleted, with its [LIVE_ROW_NAMES]. Only a deletion sets archivedAt. */
internal const val LIVE_ROW = "attribute_exists(#cid) AND attribute_not_exists(#aa)"
internal val LIVE_ROW_NAMES = mapOf("#cid" to CONVERSATION_ID_KEY, "#aa" to ARCHIVED_AT_KEY)

/**
 * One durable run generating a conversation's reply, tracked in the pendingRuns
 * String Set. Encoded as a single delimited string (unit-separator (U+001F), absent
 * from UUID ids / vendor enum / model names) so it fits one set element.
 * [author] is the customer whose turn started the run, recorded then: who may
 * watch it whole, whoever writes in the conversation meanwhile. An entry
 * written before it was recorded has none ([authorOr]).
 */
data class PendingRun(
    val responseMessageId: String,
    val runId: String,
    val vendor: String,
    val model: String,
    val author: String? = null,
    /** The run started from a Mac app (it has the Mac's runner id), so its Coding steps run on that Mac. */
    val onMac: Boolean = false,
) {
    fun encode(): String = (
        listOf(responseMessageId, runId, vendor, model) +
            if (onMac) listOf(author.orEmpty(), ON_MAC) else listOfNotNull(author)
        ).joinToString(DELIM)

    /** [author], or [owner] for an entry from before it was recorded: only the owner's turns were kept then. */
    fun authorOr(owner: String): String = author ?: owner

    companion object {
        private const val DELIM = "\u001F"
        private const val ON_MAC = "onMac"
        fun decode(s: String): PendingRun? {
            val p = s.split(DELIM)
            if (p.size !in 4..6 || p[0].isEmpty() || p[1].isEmpty()) return null
            if (p.size == 6 && p[5] != ON_MAC) return null
            return PendingRun(p[0], p[1], p[2], p[3], p.getOrNull(4)?.takeIf { it.isNotEmpty() }, onMac = p.size == 6)
        }
    }
}

/**
 * The display/lifecycle attributes of a Conversation row that live outside the
 * thin [Conversation] data class (raw DynamoDB attributes). Read in one GetItem
 * where several of them are needed together (e.g. forking).
 */
/** What a conditional touch of a conversation row found. */
enum class TouchResult {
    TOUCHED,
    /** No live row under that key: the conversation was deleted, or the key isn't the owner's. */
    NO_ROW,
    /** The update failed for another reason; the row may well exist. */
    FAILED
}

/** What a message write says about the owner's unread state, beside bumping updatedAt. */
enum class ReadStamp {
    /** An AI reply was saved: the conversation has something new for its owner. */
    REPLIED,
    /** The owner wrote in it: they have read what came before. */
    READ
}

/** A reply saved after the owner's last read. No read stamp counts as read (rows from before). */
internal fun isUnread(item: Map<String, AttributeValue>?): Boolean {
    val replied = item?.get(LAST_REPLY_AT_KEY)?.s()?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return false
    val read = item[LAST_READ_AT_KEY]?.s()?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return false
    return replied.isAfter(read)
}

data class ConversationAttributes(
    val title: String? = null,
    val pinnedAt: String? = null,
    val archivedAt: String? = null,
    val projectId: String? = null,
    val parentConversationId: String? = null,
    val space: Space = Space.CHAT
)

/** The most messages one page of a Query holds: the smallest take ten times their stored size once parsed, so DynamoDB's 1 MB alone is no bound. */
internal const val PAGE_ROWS = 1000

/** The most a row takes in a table, as DynamoDB counts it. */
internal const val LARGEST_ROW_BYTES = 400L * 1024

/** What a message, sent or pushed, leaves free of it for what its row gets later: its place in the conversation, times, a snapshot's mark, the message it was forked from. */
internal const val ROW_RESERVE_BYTES = 4L * 1024

/** How many messages the end of a conversation is ([ConversationRepository.getNewestMessages]): more than its row names, and than a turn takes ([com.genflowly.service.TurnSize]). */
internal const val NEWEST_MESSAGES = 51

/**
 * Most reads behind one listing page. Past it the page comes back short with its key,
 * so a long run of archived rows can't hold a request open.
 */
private const val MAX_LISTING_QUERIES_PER_PAGE = 20

/** Message attributes: a reply a context snapshot folds up to, and a fork copy's source message. */
private const val FORKED_FROM_MESSAGE_ID = "forkedFromMessageId"

/**
 * A build row's space attributes: `space` and the buildUpdatedAtIndex key
 * (its owner). A chat row carries neither, so it never enters that index.
 */
private fun spaceAttributes(space: Space, customerId: String): Map<String, AttributeValue> =
    if (space == Space.BUILD) mapOf(
        SPACE_KEY to AttributeValue.builder().s(Space.BUILD.wire).build(),
        BUILD_CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()
    ) else emptyMap()

private fun spaceOf(item: Map<String, AttributeValue>?): Space = Space.ofStored(item?.get(SPACE_KEY)?.s())

/**
 * Data access for the Conversation and Message tables.
 */
class ConversationRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    private val usageRollupRepository: UsageRollupRepository,
    /** Numbers every build-space write for the Mac app's sync; null leaves build rows unnumbered. */
    private val syncSequence: BuildSyncSequenceRepository? = null,
    /** What whole-conversation reads may take of this instance. */
    val reads: ConversationReads = ConversationReads(),
) {
    private val sequenceIndex = MessageSequenceIndex(dynamoDbClient, logger, reads.limits)

    /** Who wrote the message of a conversation that the server received first, and when that was. */
    private class FirstMessage(val author: String, val receivedAt: String)

    private val firstMessages = TtlCache<String, FirstMessage>(Duration.ofMinutes(5), capacity = 10_000)

    /** False, and nothing written, when the conversation is there already and it is to be [onlyNew]. */
    suspend fun createConversation(
        conversation: Conversation, onlyNew: Boolean = false,
    ): Boolean = withContext(Dispatchers.IO) {
        try {
            val base = mutableMapOf(
                CUSTOMER_ID_KEY to AttributeValue.builder()
                    .s(conversation.customerId).build(),
                CONVERSATION_ID_KEY to AttributeValue.builder().s
                    (conversation.conversationId)
                    .build(),
                "client" to AttributeValue.builder().s(conversation.client).build(),
            )
            conversation.projectId?.takeIf { it.isNotBlank() }?.let {
                base[PROJECT_ID_KEY] = AttributeValue.builder().s(it).build()
            }
            base += spaceAttributes(conversation.space, conversation.customerId)
            val item = withTimestamps(base)

            val putReq = PutItemRequest.builder()
                .tableName(CONVERSATION_TABLE)
                .item(item)
                .apply { if (onlyNew) conditionExpression("attribute_not_exists($CONVERSATION_ID_KEY)") }
                .build()

            try {
                dynamoDbClient.putItem(putReq)
            } catch (e: ConditionalCheckFailedException) {
                return@withContext false
            }
            if (conversation.space == Space.BUILD) stampBuildRow(conversation.customerId, conversation.conversationId, item)
            logger.info("Created Conversation for ${conversation
                .customerId} to DynamoDB")
            true
        } catch (e: Exception) {
            logger.error("Failed to Create Conversation in DynamoDB", e)
            throw e
        }
    }

    /**
     * Creates the Conversation row of a fork in a single put: unlike the
     * create-then-update dance of organic conversations (title generated
     * later, pin set by hand), a fork knows its title, pin state and parent at
     * birth, and the ids its [newest] copies will have, which the row names
     * ([RECENT_MESSAGES_KEY]) in case the message index lists them late.
     * Returns the stamped createdAt/updatedAt instant.
     */
    suspend fun createForkedConversation(
        conversation: Conversation,
        title: String,
        pinnedAt: String?,
        parentConversationId: String,
        newest: List<String>,
    ): String = withContext(Dispatchers.IO) {
        try {
            val now = Instant.now().toString()
            val item = mutableMapOf(
                CUSTOMER_ID_KEY to AttributeValue.builder().s(conversation.customerId).build(),
                CONVERSATION_ID_KEY to AttributeValue.builder().s(conversation.conversationId).build(),
                "client" to AttributeValue.builder().s(conversation.client).build(),
                "title" to AttributeValue.builder().s(title).build(),
                PARENT_CONVERSATION_ID_KEY to AttributeValue.builder().s(parentConversationId).build(),
                "createdAt" to AttributeValue.builder().s(now).build(),
                "updatedAt" to AttributeValue.builder().s(now).build()
            )
            conversation.projectId?.takeIf { it.isNotBlank() }?.let {
                item[PROJECT_ID_KEY] = AttributeValue.builder().s(it).build()
            }
            pinnedAt?.let {
                item[PINNED_AT_KEY] = AttributeValue.builder().s(it).build()
            }
            if (newest.isNotEmpty()) {
                val savedAt = System.currentTimeMillis()
                item[RECENT_MESSAGES_KEY] = AttributeValue.fromSs(newest.map { RecentMessage(savedAt, it).encode() })
            }
            item += spaceAttributes(conversation.space, conversation.customerId)

            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .item(item)
                    .build()
            )
            if (conversation.space == Space.BUILD) stampBuildRow(conversation.customerId, conversation.conversationId, item, SYNC_UPDATED_AT_KEY, PIN_UPDATED_AT_KEY)
            logger.info("Created forked Conversation ${conversation.conversationId} " +
                "from $parentConversationId for ${conversation.customerId}")
            now
        } catch (e: Exception) {
            logger.error("Failed to create forked Conversation in DynamoDB", e)
            throw e
        }
    }

    /**
     * The out-of-data-class attributes of one Conversation row in a single
     * GetItem. Null when the row doesn't exist.
     */
    suspend fun getConversationAttributes(
        conversationId: String,
        customerId: String
    ): ConversationAttributes? = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CONVERSATION_TABLE)
                .key(mapOf(
                    CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                ))
                .build()
        )
        val item = response.item()?.takeIf { it.isNotEmpty() } ?: return@withContext null
        ConversationAttributes(
            title = item["title"]?.s(),
            pinnedAt = item[PINNED_AT_KEY]?.s(),
            archivedAt = item[ARCHIVED_AT_KEY]?.s(),
            projectId = item[PROJECT_ID_KEY]?.s(),
            parentConversationId = item[PARENT_CONVERSATION_ID_KEY]?.s(),
            space = spaceOf(item)
        )
    }

    /**
     * Bumps the conversation's updatedAt to now, so it surfaces at the top of
     * the last-activity-ordered listing ([CONVERSATION_CUSTOMER_UPDATED_GSI_KEY]),
     * and folds the message's vendors into the row's denormalized [VENDORS_KEY]
     * String Set in the same write — list endpoints render vendor badges from
     * that set instead of reading the Message table. [saved] is the message just
     * saved, which the row names from then on ([RECENT_MESSAGES_KEY]).
     *
     * Guarded so a wrong (customerId, conversationId) pair — e.g. a sender who
     * isn't the owner of a shared conversation — never creates a phantom row,
     * and a deleted conversation's row stays as the deletion left it: NO_ROW.
     */
    suspend fun touchConversation(
        customerId: String,
        conversationId: String,
        vendors: Set<String> = emptySet(),
        stamp: ReadStamp? = null,
        saved: String? = null,
    ): TouchResult = withContext(Dispatchers.IO) {
        try {
            val attrNames = (LIVE_ROW_NAMES + ("#ua" to "updatedAt")).toMutableMap()
            val attrValues = mutableMapOf<String, AttributeValue>(
                ":now" to AttributeValue.builder().s(Instant.now().toString()).build()
            )
            var updateExpression = "SET #ua = :now"
            when (stamp) {
                ReadStamp.REPLIED -> { updateExpression += ", #lr = :now"; attrNames["#lr"] = LAST_REPLY_AT_KEY }
                ReadStamp.READ -> { updateExpression += ", #rd = :now"; attrNames["#rd"] = LAST_READ_AT_KEY }
                null -> {}
            }
            val adds = mutableListOf<String>()
            if (vendors.isNotEmpty()) {
                adds += "#v :vendors"
                attrNames["#v"] = VENDORS_KEY
                attrValues[":vendors"] = AttributeValue.builder().ss(vendors).build()
            }
            if (saved != null) {
                adds += "#rm :saved"
                attrNames["#rm"] = RECENT_MESSAGES_KEY
                attrValues[":saved"] = AttributeValue.fromSs(listOf(RecentMessage(System.currentTimeMillis(), saved).encode()))
            }
            if (adds.isNotEmpty()) updateExpression += " ADD ${adds.joinToString(", ")}"
            val updated = dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .key(conversationKey(customerId, conversationId))
                    .updateExpression(updateExpression)
                    .conditionExpression(LIVE_ROW)
                    .expressionAttributeNames(attrNames)
                    .expressionAttributeValues(attrValues)
                    .apply { if (saved != null) returnValues(ReturnValue.UPDATED_NEW) }
                    .build()
            )
            if (saved != null) dropOldRecentMessages(customerId, conversationId, updated.attributes()[RECENT_MESSAGES_KEY]?.ss().orEmpty())
            TouchResult.TOUCHED
        } catch (e: ConditionalCheckFailedException) {
            TouchResult.NO_ROW
        } catch (e: Exception) {
            // Best-effort: a failed touch must not fail the message write
            logger.error("Failed to touch conversation $conversationId", e)
            TouchResult.FAILED
        }
    }

    /** Keeps the row's [RECENT_MESSAGES_KEY], now [entries], small. Best effort: the next message tries again. */
    private fun dropOldRecentMessages(customerId: String, conversationId: String, entries: Collection<String>) {
        val old = RecentMessage.surplus(entries).ifEmpty { return }
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .key(conversationKey(customerId, conversationId))
                    .updateExpression("DELETE #rm :old")
                    .conditionExpression("attribute_exists(#cid)")
                    .expressionAttributeNames(mapOf("#rm" to RECENT_MESSAGES_KEY, "#cid" to CONVERSATION_ID_KEY))
                    .expressionAttributeValues(mapOf(":old" to AttributeValue.fromSs(old)))
                    .build()
            )
        } catch (e: Exception) {
            logger.warn("Could not drop old recent messages of conversation $conversationId", e.redactedForLog())
        }
    }

    /**
     * The owner has read the conversation now. Keyed by the caller, so it's a no-op
     * (false) for anyone but the owner: their row doesn't exist under that key.
     */
    suspend fun markConversationRead(customerId: String, conversationId: String): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                    ))
                    .updateExpression("SET #rd = :now")
                    .conditionExpression("attribute_exists(#cid)")
                    .expressionAttributeNames(mapOf("#rd" to LAST_READ_AT_KEY, "#cid" to CONVERSATION_ID_KEY))
                    .expressionAttributeValues(mapOf(":now" to AttributeValue.builder().s(Instant.now().toString()).build()))
                    .returningBuildRow()
                    .build()
            ).stampSynced(customerId, conversationId, SYNC_UPDATED_AT_KEY)
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /**
     * Adds a durable run to the set currently generating this conversation's
     * reply, so a reload can rediscover "assistant is mid-run" and reattach. A
     * multi-vendor turn fans out to N concurrent runs, so this is a String Set —
     * each parallel vendor request ADDs its own entry atomically without clobbering
     * the others. Best-effort: a failure must never fail the generation. Returns
     * false if the conversation doesn't exist or was deleted.
     */
    suspend fun addPendingRun(
        customerId: String,
        conversationId: String,
        run: PendingRun
    ): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                    ))
                    .updateExpression("ADD #pr :e")
                    .conditionExpression(LIVE_ROW)
                    .expressionAttributeNames(mapOf("#pr" to PENDING_RUNS_KEY) + LIVE_ROW_NAMES)
                    .expressionAttributeValues(mapOf(":e" to AttributeValue.builder().ss(run.encode()).build()))
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        } catch (e: Exception) {
            logger.error("Failed to add pending run on conversation $conversationId", e)
            false
        }
    }

    /**
     * Removes one finished run from the pending set (DynamoDB drops the attribute
     * once it's empty). Best-effort: true once the run is no longer pending, also
     * because its conversation is gone. Clears only this run's entry so the other
     * vendors' in-flight runs stay reattachable.
     */
    suspend fun removePendingRun(
        customerId: String,
        conversationId: String,
        run: PendingRun
    ): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                    ))
                    .updateExpression("DELETE #pr :e")
                    // An update on a missing item creates it: a run ending after its
                    // conversation was deleted must not bring a bare row back.
                    .conditionExpression("attribute_exists(#cid)")
                    .expressionAttributeNames(mapOf("#pr" to PENDING_RUNS_KEY, "#cid" to CONVERSATION_ID_KEY))
                    .expressionAttributeValues(mapOf(":e" to AttributeValue.builder().ss(run.encode()).build()))
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            true
        } catch (e: Exception) {
            logger.error("Failed to remove pending run on conversation $conversationId", e)
            false
        }
    }

    /**
     * The durable runs currently generating this conversation's reply — one per
     * in-flight vendor — or empty. Malformed/legacy entries are skipped.
     */
    suspend fun getPendingRuns(
        customerId: String,
        conversationId: String
    ): List<PendingRun> = pendingRunsRow(customerId, conversationId).pendingRuns()

    /**
     * Whether a run that writes the reply [responseMessageId] hasn't ended. The entry of one goes only after its reply is
     * stored, or never will be; a deleted conversation takes no reply, and may keep the entry.
     */
    suspend fun isBeingWritten(customerId: String, conversationId: String, responseMessageId: String): Boolean {
        val row = pendingRunsRow(customerId, conversationId)
        return ARCHIVED_AT_KEY !in row && row.pendingRuns().any { it.responseMessageId == responseMessageId }
    }

    private fun Map<String, AttributeValue>.pendingRuns() = this[PENDING_RUNS_KEY]?.ss().orEmpty().mapNotNull(PendingRun::decode)

    private suspend fun pendingRunsRow(customerId: String, conversationId: String): Map<String, AttributeValue> = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CONVERSATION_TABLE)
                .key(mapOf(
                    CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                ))
                .projectionExpression("#pr, #aa")
                .expressionAttributeNames(mapOf("#pr" to PENDING_RUNS_KEY, "#aa" to ARCHIVED_AT_KEY))
                .build()
        ).item().orEmpty()
    }

    /**
     * Stores a generated [title] on a conversation that has none: one it was given while
     * this was being generated stands. Returns the title it has then; null when it was
     * deleted, of which only a tombstone may be left.
     */
    suspend fun updateConversationTitle(
        conversationId: String,
        customerId: String,
        title: String
    ): String? = withContext(Dispatchers.IO) {
        try {
            val updateReq = UpdateItemRequest.builder()
                .tableName(CONVERSATION_TABLE)
                .key(mapOf(
                    CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                ))
                .updateExpression("SET #t = :title")
                .conditionExpression("attribute_exists(#cid) AND attribute_not_exists(#aa) AND (attribute_not_exists(#t) OR #t = :none)")
                .expressionAttributeNames(mapOf("#t" to "title", "#cid" to CONVERSATION_ID_KEY, "#aa" to ARCHIVED_AT_KEY))
                .expressionAttributeValues(mapOf(":title" to s(title), ":none" to s("")))
                .returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
                .returningBuildRow()
                .build()

            dynamoDbClient.updateItem(updateReq).stampSynced(customerId, conversationId, SYNC_UPDATED_AT_KEY, touch = true)
            // Title text is derived from the user's conversation — id only.
            logger.info("Updated title for conversation $conversationId")
            title
        } catch (e: ConditionalCheckFailedException) {
            val row = e.item().orEmpty()
            logger.info("Not titling conversation $conversationId: it was titled meanwhile or no longer exists")
            if (ARCHIVED_AT_KEY in row) null else row["title"]?.s()
        } catch (e: Exception) {
            logger.error("Failed to update conversation title in DynamoDB", e)
            title
        }
    }

    suspend fun pinConversation(
        conversationId: String,
        customerId: String
    ) = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                    ))
                    .updateExpression("SET #pa = :now")
                    // Guard against creating a phantom row for a conversation that doesn't exist
                    .conditionExpression("attribute_exists($CONVERSATION_ID_KEY)")
                    .expressionAttributeNames(mapOf("#pa" to PINNED_AT_KEY))
                    .expressionAttributeValues(mapOf(":now" to AttributeValue.builder().s(Instant.now().toString()).build()))
                    .returningBuildRow()
                    .build()
            ).stampSynced(customerId, conversationId, PIN_UPDATED_AT_KEY, touch = true)
            logger.info("Pinned conversation $conversationId for customer $customerId")
        } catch (e: Exception) {
            logger.error("Failed to pin conversation $conversationId", e)
            throw e
        }
    }

    suspend fun unpinConversation(
        conversationId: String,
        customerId: String
    ) = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                    ))
                    .updateExpression("REMOVE #pa")
                    .conditionExpression("attribute_exists($CONVERSATION_ID_KEY)")
                    .expressionAttributeNames(mapOf("#pa" to PINNED_AT_KEY))
                    .returningBuildRow()
                    .build()
            ).stampSynced(customerId, conversationId, PIN_UPDATED_AT_KEY, touch = true)
            logger.info("Unpinned conversation $conversationId for customer $customerId")
        } catch (e: Exception) {
            logger.error("Failed to unpin conversation $conversationId", e)
            throw e
        }
    }

    /**
     * Puts the conversation into a project. SET overwrites any previous
     * assignment, so this is also the "move between projects" write.
     *
     * updatedAt is bumped in the same write: it is the projectIndex sort key,
     * so a fresh assignment sorts to the top of its project's list (and
     * surfaces in recents). Unassignment deliberately does NOT bump — the
     * project-delete sweep unassigns in bulk and must not flood recents.
     */
    suspend fun setConversationProject(
        conversationId: String,
        customerId: String,
        projectId: String
    ) = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                    ))
                    .updateExpression("SET #pid = :pid, #ua = :now")
                    // Guard against creating a phantom row for a conversation that doesn't exist
                    .conditionExpression("attribute_exists($CONVERSATION_ID_KEY)")
                    .expressionAttributeNames(mapOf("#pid" to PROJECT_ID_KEY, "#ua" to "updatedAt"))
                    .expressionAttributeValues(mapOf(
                        ":pid" to AttributeValue.builder().s(projectId).build(),
                        ":now" to AttributeValue.builder().s(Instant.now().toString()).build()
                    ))
                    .returningBuildRow()
                    .build()
            ).stampSynced(customerId, conversationId, SYNC_UPDATED_AT_KEY)
            logger.info("Assigned conversation $conversationId to project $projectId for customer $customerId")
        } catch (e: Exception) {
            logger.error("Failed to assign conversation $conversationId to project $projectId", e)
            throw e
        }
    }

    suspend fun removeConversationProject(
        conversationId: String,
        customerId: String
    ) = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                    ))
                    .updateExpression("REMOVE #pid")
                    .conditionExpression("attribute_exists($CONVERSATION_ID_KEY)")
                    .expressionAttributeNames(mapOf("#pid" to PROJECT_ID_KEY))
                    .returningBuildRow()
                    .build()
            ).stampSynced(customerId, conversationId, SYNC_UPDATED_AT_KEY)
            logger.info("Unassigned conversation $conversationId from its project for customer $customerId")
        } catch (e: Exception) {
            logger.error("Failed to unassign conversation $conversationId from its project", e)
            throw e
        }
    }

    suspend fun isConversationArchived(
        conversationId: String,
        customerId: String
    ): Boolean = withContext(Dispatchers.IO) {
        val getReq = GetItemRequest.builder()
            .tableName(CONVERSATION_TABLE)
            .key(mapOf(
                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
            ))
            .projectionExpression(ARCHIVED_AT_KEY)
            .build()
        val response = dynamoDbClient.getItem(getReq)
        response.item()?.containsKey(ARCHIVED_AT_KEY) == true
    }

    /**
     * What the conversation's row says to someone who opens it or adds to it: [recentMessageIds] are its newest messages, which the message
     * index may not list yet, and [youngMessageIds] those of them saved within the time it takes to list one.
     */
    class ConversationHead(
        val title: String?, val pendingRuns: List<PendingRun>, val recentMessageIds: List<String>, val youngMessageIds: List<String> = recentMessageIds,
    )

    /** The [ConversationHead] of [customerId]'s conversation, read consistently (GetItem on the table key). */
    suspend fun getConversationHead(customerId: String, conversationId: String): ConversationHead = withContext(Dispatchers.IO) {
        val row = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CONVERSATION_TABLE)
                .key(conversationKey(customerId, conversationId))
                .projectionExpression("#t, #pr, #rm")
                .expressionAttributeNames(mapOf("#t" to "title", "#pr" to PENDING_RUNS_KEY, "#rm" to RECENT_MESSAGES_KEY))
                .consistentRead(true)
                .build()
        ).item().orEmpty()
        val recent = row[RECENT_MESSAGES_KEY]?.ss().orEmpty().mapNotNull(RecentMessage::decode).distinctBy { it.messageId }
        ConversationHead(
            title = row["title"]?.s(),
            pendingRuns = row[PENDING_RUNS_KEY]?.ss().orEmpty().mapNotNull(PendingRun::decode),
            recentMessageIds = recent.map { it.messageId },
            youngMessageIds = recent.filter { it.savedAtMs > System.currentTimeMillis() - RecentMessage.YOUNG_MS }.map { it.messageId },
        )
    }

    suspend fun getConversationTitle(
        conversationId: String,
        customerId: String
    ): String? = withContext(Dispatchers.IO) {
        val getReq = GetItemRequest.builder()
            .tableName(CONVERSATION_TABLE)
            .key(mapOf(
                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
            ))
            .build()
        val response = dynamoDbClient.getItem(getReq)
        response.item()?.get("title")?.s()
    }

    /**
     * The conversation [conversationId] on the row of the account it belongs to, by its id alone: an
     * account it is shared with doesn't know the owner's customerId. Finding whose it is can take a
     * read of all of it, on the share of [askedBy] in the readers' budget: everyone without an account
     * asks as [ConversationReads.PUBLIC_CLIENT], and so can't keep anyone with one from their conversations.
     */
    suspend fun getConversationById(conversationId: String, askedBy: String): Conversation? = withContext(Dispatchers.IO) {
        val item = ownersRow(conversationId, rowsOf(conversationId), askedBy) ?: return@withContext null
        val ownerCustomerId = item[CUSTOMER_ID_KEY]?.s() ?: return@withContext null
        val client = item["client"]?.s() ?: return@withContext null
        Conversation(
            conversationId = conversationId,
            customerId = ownerCustomerId,
            client = client,
            space = spaceOf(item),
            deleted = item.containsKey(ARCHIVED_AT_KEY)
        )
    }

    /**
     * Whether the conversation [conversationId] is another account's than [customerId]'s; an id nothing
     * is stored by is nobody's. A row takes a moment to reach the index, so while it lists none the
     * account's own row and the messages decide, both read consistently.
     */
    suspend fun isAnotherAccounts(customerId: String, conversationId: String): Boolean = withContext(Dispatchers.IO) {
        val rows = rowsOf(conversationId)
        if (rows.isNotEmpty()) return@withContext ownersRow(conversationId, rows, askedBy = customerId)?.get(CUSTOMER_ID_KEY)?.s() != customerId
        getConversationRow(customerId, conversationId) == null && hasMessages(conversationId)
    }

    private fun hasMessages(conversationId: String): Boolean = dynamoDbClient.query(
        QueryRequest.builder()
            .tableName(MESSAGE_TABLE)
            .keyConditionExpression("$CONVERSATION_ID_KEY = :cid")
            .expressionAttributeValues(mapOf(":cid" to s(conversationId)))
            .projectionExpression(CONVERSATION_ID_KEY)
            .limit(1)
            .consistentRead(true)
            .build()
    ).items().isNotEmpty()

    /** Every account's row by the id [conversationId], from the [CONVERSATION_ID_GSI_KEY] index. */
    private fun rowsOf(conversationId: String): List<Map<String, AttributeValue>> = dynamoDbClient.query(
        QueryRequest.builder()
            .tableName(CONVERSATION_TABLE)
            .indexName(CONVERSATION_ID_GSI_KEY)
            .keyConditionExpression("$CONVERSATION_ID_KEY = :cid")
            .expressionAttributeValues(mapOf(":cid" to s(conversationId)))
            .build()
    ).items()

    /**
     * The row among [rows] of the account the conversation belongs to: the only one there is, or, of
     * several, the one that what no client can choose names: a fork's own row names its parent, and any
     * other conversation is the account's whose message the server received first. Null when neither
     * names one.
     */
    private suspend fun ownersRow(conversationId: String, rows: List<Map<String, AttributeValue>>, askedBy: String): Map<String, AttributeValue>? {
        if (rows.size <= 1) return rows.firstOrNull()
        rows.firstOrNull { it.containsKey(PARENT_CONVERSATION_ID_KEY) }?.let { return it }
        // While one of the accounts deletes the conversation, the first message is the last to go (PurgeRepository.deleteMessages).
        val author = firstAuthor(conversationId, askedBy, remember = rows.none { it.containsKey(ARCHIVED_AT_KEY) }) ?: return null
        return rows.firstOrNull { it[CUSTOMER_ID_KEY]?.s() == author }
    }

    /**
     * The author of the message of [conversationId] that the server received first; null when it has none. Only the whole conversation
     * tells: the index can miss the first message for a moment, and messages pushed at once get equal numbers. A link is enough to ask, so
     * the answer is remembered for a while unless [remember] is false, and the read takes room in the readers' budget: outside a lease, in
     * the share of [askedBy].
     */
    private suspend fun firstAuthor(conversationId: String, askedBy: String, remember: Boolean): String? {
        val first = firstMessages.getOrLoad(conversationId) {
            var first: FirstMessage? = null
            forEachRow(conversationId, listOf(CUSTOMER_ID_KEY, "updatedAt"), contentFor = askedBy) { message ->
                val receivedAt = message["updatedAt"]?.s().orEmpty()
                if (first.let { it == null || receivedAt < it.receivedAt }) first = FirstMessage(message[CUSTOMER_ID_KEY]?.s().orEmpty(), receivedAt)
            }
            first
        } ?: return null
        // While it is this new, one received before it may still be on its way into the table.
        if (!remember || first.receivedAt > Instant.now().minus(FIRST_MESSAGE_SETTLED).toString()) firstMessages.invalidate(conversationId)
        return first.author
    }

    /**
     * Fetches up to [pageSize] conversations of [space] for the given customer,
     * most recently updated first (updatedAt is bumped on every message write).
     * Chat reads [CONVERSATION_CUSTOMER_UPDATED_GSI_KEY], which holds every
     * row, and drops the build ones; build reads the sparse
     * [CONVERSATION_BUILD_UPDATED_GSI_KEY], which holds only build rows.
     *
     * @param customerId   Partition value to filter by.
     * @param pageSize     Maximum number of items to return (default 10).
     * @param exclusiveStartKey  Opaque JSON string returned as [GetCustomerConversationsResponse.lastEvaluatedKey]
     *                     from a previous call. Pass null for the first page.
     */
    suspend fun getConversationsByCustomerPaginated(
        customerId: String,
        pageSize: Int = 10,
        exclusiveStartKey: String? = null,
        space: Space = Space.CHAT
    ): GetCustomerConversationsResponse = withContext(Dispatchers.IO) {
        val (indexName, partitionKey) = when (space) {
            Space.CHAT -> CONVERSATION_CUSTOMER_UPDATED_GSI_KEY to CUSTOMER_ID_KEY
            Space.BUILD -> CONVERSATION_BUILD_UPDATED_GSI_KEY to BUILD_CUSTOMER_ID_KEY
        }
        val page = readListingRows(
            customerId = customerId,
            space = space,
            pageSize = pageSize,
            startKey = decodeStartKey(exclusiveStartKey, setOf(partitionKey, "updatedAt", CUSTOMER_ID_KEY, CONVERSATION_ID_KEY)),
            // The listing GSIs' INCLUDE projections carry neither projectId,
            // parentConversationId, pinnedAt, vendors nor space, and changing a
            // GSI projection means replacing the index: each read's rows
            // (≤50 keys) are batch-got from the base table instead.
            baseProjection = "$CONVERSATION_ID_KEY, #pid, #parent, #pa, #v, #lr, #rd, #sp",
            baseNames = mapOf(
                "#pid" to PROJECT_ID_KEY,
                "#parent" to PARENT_CONVERSATION_ID_KEY,
                "#pa" to PINNED_AT_KEY,
                "#v" to VENDORS_KEY,
                "#lr" to LAST_REPLY_AT_KEY,
                "#rd" to LAST_READ_AT_KEY,
                "#sp" to SPACE_KEY
            )
        ) { limit, startKey ->
            QueryRequest.builder()
                .tableName(CONVERSATION_TABLE)
                .indexName(indexName)
                .keyConditionExpression("#cid = :cid")
                .filterExpression("attribute_not_exists(#aa)")
                .expressionAttributeNames(mapOf("#cid" to partitionKey, "#aa" to ARCHIVED_AT_KEY))
                .expressionAttributeValues(mapOf(
                    ":cid" to AttributeValue.builder().s(customerId).build()
                ))
                .scanIndexForward(false) // newest first (descending by sort key)
                .limit(limit)
                .apply { startKey?.let { exclusiveStartKey(it) } }
                .build()
        }

        val conversations = page.rows.mapNotNull { (item, baseRow) ->
            val convId = item[CONVERSATION_ID_KEY]?.s() ?: return@mapNotNull null
            ConversationSummary(
                conversationId = convId,
                title = item["title"]?.s(),
                createdAt = item["createdAt"]?.s(),
                updatedAt = item["updatedAt"]?.s(),
                pinnedAt = baseRow?.get(PINNED_AT_KEY)?.s(),
                vendors = resolveVendors(customerId, convId, baseRow?.get(VENDORS_KEY)),
                projectId = baseRow?.get(PROJECT_ID_KEY)?.s(),
                parentConversationId = baseRow?.get(PARENT_CONVERSATION_ID_KEY)?.s(),
                unread = isUnread(baseRow),
                space = space
            )
        }

        GetCustomerConversationsResponse(conversations = conversations, lastEvaluatedKey = encodeStartKey(page.nextKey))
    }

    /**
     * One page of the customer's pinned (and not archived) conversations of
     * [space], most recently pinned first.
     *
     * Queries the sparse [CONVERSATION_PINNED_GSI_KEY] index: pinnedAt only
     * exists while a conversation is pinned, so the index holds exactly the
     * pinned set, pre-sorted by the sort key — read cost scales with pinned
     * count, not the customer's total conversations. The index projection
     * carries the summary fields; the base-table batch-get adds the read
     * stamps and the space, and the other space's rows are dropped there.
     */
    suspend fun getPinnedConversationsByCustomer(
        customerId: String,
        pageSize: Int = 50,
        exclusiveStartKey: String? = null,
        space: Space = Space.CHAT
    ): GetPinnedConversationsResponse = withContext(Dispatchers.IO) {
        val page = readListingRows(
            customerId = customerId,
            space = space,
            pageSize = pageSize,
            startKey = decodeStartKey(exclusiveStartKey, setOf(CUSTOMER_ID_KEY, PINNED_AT_KEY, CONVERSATION_ID_KEY)),
            // The pinned index's INCLUDE projection lacks the read stamps and the
            // space, and changing it means replacing the index.
            baseProjection = "$CONVERSATION_ID_KEY, #lr, #rd, #sp",
            baseNames = mapOf("#lr" to LAST_REPLY_AT_KEY, "#rd" to LAST_READ_AT_KEY, "#sp" to SPACE_KEY)
        ) { limit, startKey ->
            QueryRequest.builder()
                .tableName(CONVERSATION_TABLE)
                .indexName(CONVERSATION_PINNED_GSI_KEY)
                .keyConditionExpression("#cid = :cid")
                .filterExpression("attribute_not_exists(#aa)")
                .expressionAttributeNames(mapOf(
                    "#cid" to CUSTOMER_ID_KEY,
                    "#aa" to ARCHIVED_AT_KEY
                ))
                .expressionAttributeValues(mapOf(
                    ":cid" to AttributeValue.builder().s(customerId).build()
                ))
                .scanIndexForward(false) // most recently pinned first
                .limit(limit)
                .apply { startKey?.let { exclusiveStartKey(it) } }
                .build()
        }

        val conversations = page.rows.mapNotNull { (item, baseRow) ->
            val convId = item[CONVERSATION_ID_KEY]?.s() ?: return@mapNotNull null
            ConversationSummary(
                conversationId = convId,
                title = item["title"]?.s(),
                createdAt = item["createdAt"]?.s(),
                updatedAt = item["updatedAt"]?.s(),
                pinnedAt = item[PINNED_AT_KEY]?.s(),
                vendors = resolveVendors(customerId, convId, item[VENDORS_KEY]),
                projectId = item[PROJECT_ID_KEY]?.s(),
                parentConversationId = item[PARENT_CONVERSATION_ID_KEY]?.s(),
                unread = isUnread(baseRow),
                space = space
            )
        }

        GetPinnedConversationsResponse(conversations = conversations, lastEvaluatedKey = encodeStartKey(page.nextKey))
    }

    /** A listing page's index rows, each with its base-table row (null when the row is gone), and where the next page starts. */
    private class ListingRows(
        val rows: List<Pair<Map<String, AttributeValue>, Map<String, AttributeValue>?>>,
        val nextKey: Map<String, AttributeValue>?
    )

    /**
     * Reads a listing index until [pageSize] rows of [space] are in hand, the
     * rows run out, or [MAX_LISTING_QUERIES_PER_PAGE] reads were made. Each
     * read's rows are batch-got from the base table ([baseProjection] must
     * name `#sp`) and kept only when their space is [space]; a row whose base
     * row is gone counts as chat. DynamoDB applies Limit before the filter, so
     * a read can come back short or empty with more behind it; asking only for
     * the rows still missing keeps LastEvaluatedKey on the last row read, and
     * every row up to it was kept or dropped, so the next page starts right
     * after it.
     */
    private suspend fun readListingRows(
        customerId: String,
        space: Space,
        pageSize: Int,
        startKey: Map<String, AttributeValue>?,
        baseProjection: String,
        baseNames: Map<String, String>,
        query: (limit: Int, startKey: Map<String, AttributeValue>?) -> QueryRequest
    ): ListingRows {
        val rows = mutableListOf<Pair<Map<String, AttributeValue>, Map<String, AttributeValue>?>>()
        var key = startKey
        var queries = 0
        do {
            val response = dynamoDbClient.query(query(pageSize - rows.size, key))
            val ids = response.items().mapNotNull { it[CONVERSATION_ID_KEY]?.s() }
            val baseRowByConversation: Map<String, Map<String, AttributeValue>> =
                if (ids.isEmpty()) emptyMap()
                else dynamoDbClient.batchGetWithRetry(
                    tableName = CONVERSATION_TABLE,
                    keys = ids.map {
                        mapOf(
                            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                            CONVERSATION_ID_KEY to AttributeValue.builder().s(it).build()
                        )
                    },
                    projectionExpression = baseProjection,
                    expressionAttributeNames = baseNames
                ).mapNotNull { item ->
                    item[CONVERSATION_ID_KEY]?.s()?.let { it to item }
                }.toMap()
            response.items().forEach { item ->
                val baseRow = item[CONVERSATION_ID_KEY]?.s()?.let { baseRowByConversation[it] }
                if (spaceOf(baseRow) == space) rows += item to baseRow
            }
            key = response.lastEvaluatedKey().takeIf { response.hasLastEvaluatedKey() && it.isNotEmpty() }
            queries++
        } while (rows.size < pageSize && key != null && queries < MAX_LISTING_QUERIES_PER_PAGE)
        return ListingRows(rows, key)
    }

    /**
     * A listing cursor as the client sent it, or null to start from the top:
     * absent, unreadable, or from another listing (its attributes aren't
     * [indexKeys], the index's and the table's keys, so DynamoDB would refuse it).
     */
    private fun decodeStartKey(exclusiveStartKey: String?, indexKeys: Set<String>): Map<String, AttributeValue>? {
        if (exclusiveStartKey.isNullOrBlank()) return null
        val keyMap: Map<String, String> = try {
            Json.decodeFromString(exclusiveStartKey)
        } catch (e: Exception) {
            logger.warn("Failed to parse exclusiveStartKey, starting from beginning: ${e.message}")
            return null
        }
        if (keyMap.keys != indexKeys) {
            logger.warn("exclusiveStartKey is from another listing, starting from beginning")
            return null
        }
        return keyMap.mapValues { (_, v) -> AttributeValue.builder().s(v).build() }
    }

    /** Serialises LastEvaluatedKey as a simple JSON string so it is safe to round-trip through the API. */
    private fun encodeStartKey(key: Map<String, AttributeValue>?): String? =
        key?.let { Json.encodeToString(it.mapValues { (_, v) -> v.s() ?: "" }) }

    /**
     * Vendors for a summary row: the denormalized [VENDORS_KEY] set when
     * present, else computed from the messages and written back so the row
     * never pays the Message-table read again. Rows written before
     * denormalization (and conversations with no AI replies yet) take the
     * fallback path.
     */
    private suspend fun resolveVendors(
        customerId: String,
        conversationId: String,
        vendorsAttr: AttributeValue?
    ): List<String>? {
        vendorsAttr?.ss()?.takeIf { it.isNotEmpty() }?.let { return it.sorted() }
        if (isAnotherAccounts(customerId, conversationId)) return null

        val found = sortedSetOf<String>()
        forEachRow(conversationId, listOf("aiConfig")) { row ->
            row["aiConfig"]?.let { config -> attributeValueToAiConfig(config).forEach { found += it.aiVendor.name } }
        }
        val vendors = found.toList()
        if (vendors.isEmpty()) return null
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                    ))
                    .updateExpression("ADD #v :vendors")
                    .conditionExpression("attribute_exists(#cid)")
                    .expressionAttributeNames(mapOf("#v" to VENDORS_KEY, "#cid" to CONVERSATION_ID_KEY))
                    .expressionAttributeValues(mapOf(":vendors" to AttributeValue.builder().ss(vendors).build()))
                    .build()
            )
        } catch (e: Exception) {
            // Best-effort backfill: the read result is correct either way
            logger.warn("Failed to backfill vendors for conversation $conversationId: ${e.message}")
        }
        return vendors
    }

    /**
     * One page of the project's conversations, most recently updated first.
     *
     * Queries the sparse [CONVERSATION_PROJECT_GSI_KEY] index (PK=projectId,
     * SK=updatedAt) — read cost scales with the project's membership, never
     * the customer's whole partition. The index is KEYS_ONLY, so one
     * BatchGetItem on the base table fills in the summary fields; archived
     * rows are dropped at that step (the index carries no archivedAt), which
     * can shrink a page below pageSize without meaning the project is
     * exhausted — callers follow [lastEvaluatedKey], not the page length.
     */
    suspend fun getConversationsByProject(
        customerId: String,
        projectId: String,
        pageSize: Int = 50,
        exclusiveStartKey: String? = null
    ): GetCustomerConversationsResponse = withContext(Dispatchers.IO) {
        val queryBuilder = QueryRequest.builder()
            .tableName(CONVERSATION_TABLE)
            .indexName(CONVERSATION_PROJECT_GSI_KEY)
            .keyConditionExpression("#pid = :pid")
            // Ownership guard — projectIds are globally unique, but a crafted
            // id must never read another customer's rows.
            .filterExpression("#cid = :cid")
            .expressionAttributeNames(mapOf(
                "#pid" to PROJECT_ID_KEY,
                "#cid" to CUSTOMER_ID_KEY
            ))
            .expressionAttributeValues(mapOf(
                ":pid" to AttributeValue.builder().s(projectId).build(),
                ":cid" to AttributeValue.builder().s(customerId).build()
            ))
            .scanIndexForward(false) // most recently updated first
            .limit(pageSize)

        if (!exclusiveStartKey.isNullOrBlank()) {
            try {
                val keyMap: Map<String, String> = Json.decodeFromString(exclusiveStartKey)
                queryBuilder.exclusiveStartKey(keyMap.mapValues { (_, v) -> AttributeValue.builder().s(v).build() })
            } catch (e: Exception) {
                logger.warn("Failed to parse project-conversations exclusiveStartKey, starting from beginning: ${e.message}")
            }
        }

        val response = dynamoDbClient.query(queryBuilder.build())

        val pageConversationIds = response.items().mapNotNull { it[CONVERSATION_ID_KEY]?.s() }
        val baseRowByConversation: Map<String, Map<String, AttributeValue>> =
            if (pageConversationIds.isEmpty()) emptyMap()
            else dynamoDbClient.batchGetWithRetry(
                tableName = CONVERSATION_TABLE,
                keys = pageConversationIds.map {
                    mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        CONVERSATION_ID_KEY to AttributeValue.builder().s(it).build()
                    )
                },
                // "title" is a DynamoDB reserved word — alias it
                projectionExpression = "$CONVERSATION_ID_KEY, #t, createdAt, updatedAt, #aa, #pa, #parent, #v, #lr, #rd, #sp",
                expressionAttributeNames = mapOf(
                    "#t" to "title",
                    "#aa" to ARCHIVED_AT_KEY,
                    "#pa" to PINNED_AT_KEY,
                    "#parent" to PARENT_CONVERSATION_ID_KEY,
                    "#v" to VENDORS_KEY,
                    "#lr" to LAST_REPLY_AT_KEY,
                    "#rd" to LAST_READ_AT_KEY,
                    "#sp" to SPACE_KEY
                )
            ).mapNotNull { item ->
                item[CONVERSATION_ID_KEY]?.s()?.let { it to item }
            }.toMap()

        // Iterate the index page (not the batch result) to keep the sort order
        val conversations = pageConversationIds.mapNotNull { convId ->
            val baseRow = baseRowByConversation[convId] ?: return@mapNotNull null
            if (baseRow[ARCHIVED_AT_KEY]?.s() != null) return@mapNotNull null
            ConversationSummary(
                conversationId = convId,
                title = baseRow["title"]?.s(),
                createdAt = baseRow["createdAt"]?.s(),
                updatedAt = baseRow["updatedAt"]?.s(),
                pinnedAt = baseRow[PINNED_AT_KEY]?.s(),
                vendors = resolveVendors(customerId, convId, baseRow[VENDORS_KEY]),
                projectId = projectId,
                parentConversationId = baseRow[PARENT_CONVERSATION_ID_KEY]?.s(),
                unread = isUnread(baseRow),
                space = spaceOf(baseRow)
            )
        }

        val nextPageToken: String? = if (response.hasLastEvaluatedKey() && response.lastEvaluatedKey().isNotEmpty()) {
            Json.encodeToString(response.lastEvaluatedKey().mapValues { (_, v) -> v.s() ?: "" })
        } else null

        GetCustomerConversationsResponse(conversations = conversations, lastEvaluatedKey = nextPageToken)
    }

    /**
     * Ids of every (non-archived or archived alike) conversation currently
     * assigned to the project. Used by project delete to unassign them, so the
     * pagination loop is exhaustive — no early exit, no item cap.
     */
    suspend fun getConversationIdsByProject(
        customerId: String,
        projectId: String
    ): List<String> = withContext(Dispatchers.IO) {
        val ids = mutableListOf<String>()
        var startKey: Map<String, AttributeValue>? = null

        do {
            // Sparse projectIndex holds only project-assigned rows, so this
            // reads exactly the project's conversations instead of filtering
            // the customer's whole partition. The customerId filter is an
            // ownership guard — projectIds are globally unique, but a crafted
            // id must never unassign another customer's rows.
            val queryBuilder = QueryRequest.builder()
                .tableName(CONVERSATION_TABLE)
                .indexName(CONVERSATION_PROJECT_GSI_KEY)
                .keyConditionExpression("#pid = :pid")
                .filterExpression("#cid = :cid")
                .expressionAttributeNames(mapOf(
                    "#cid" to CUSTOMER_ID_KEY,
                    "#pid" to PROJECT_ID_KEY
                ))
                .expressionAttributeValues(mapOf(
                    ":cid" to AttributeValue.builder().s(customerId).build(),
                    ":pid" to AttributeValue.builder().s(projectId).build()
                ))
            startKey?.let { queryBuilder.exclusiveStartKey(it) }

            val response = dynamoDbClient.query(queryBuilder.build())
            ids += response.items().mapNotNull { it[CONVERSATION_ID_KEY]?.s() }
            startKey = if (response.hasLastEvaluatedKey() && response.lastEvaluatedKey().isNotEmpty()) {
                response.lastEvaluatedKey()
            } else null
        } while (startKey != null)

        ids
    }

    // ─── Messages ─────────────────────────────────────────────────────────────

    /**
     * Writes the async memory-extraction outcome onto a message. "[]" is the
     * terminal "nothing learned" marker that stops client polling.
     */
    /** Stores the facts learned from a message. Returns false when the message no longer exists, or its facts aren't [read] any more. */
    suspend fun setMessageLearnedFacts(
        conversationId: String,
        messageId: String,
        factsJson: String,
        read: String? = null,
    ): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest.builder()
                    .tableName(MESSAGE_TABLE)
                    .key(mapOf(
                        "conversationId" to AttributeValue.builder().s(conversationId).build(),
                        "messageId" to AttributeValue.builder().s(messageId).build()
                    ))
                    .updateExpression("SET learnedFactsJson = :facts")
                    // The message may have been deleted with its conversation.
                    .conditionExpression("attribute_exists(messageId)" + if (read == null) "" else " AND learnedFactsJson = :read")
                    .expressionAttributeValues(
                        mapOf(":facts" to s(factsJson)) + read?.let { mapOf(":read" to s(it)) }.orEmpty()
                    )
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /**
     * Marks [messageId] as the reply a context snapshot folds up to. False
     * when the message no longer exists (deleted with its conversation).
     */
    suspend fun markContextSnapshot(conversationId: String, messageId: String): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest.builder()
                    .tableName(MESSAGE_TABLE)
                    .key(mapOf(
                        "conversationId" to AttributeValue.builder().s(conversationId).build(),
                        "messageId" to AttributeValue.builder().s(messageId).build()
                    ))
                    .updateExpression("SET #flag = :true")
                    .conditionExpression("attribute_exists(messageId)")
                    .expressionAttributeNames(mapOf("#flag" to CONTEXT_SNAPSHOT_FLAG))
                    .expressionAttributeValues(mapOf(":true" to AttributeValue.builder().bool(true).build()))
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /** Removes a message its conversation's deletion overtook; that deletion's job tells the index. */
    suspend fun deleteMessage(conversationId: String, messageId: String) = withContext(Dispatchers.IO) {
        dynamoDbClient.deleteItem(
            DeleteItemRequest.builder()
                .overrideConfiguration { it.indexed(IndexWrite.DeletedByJob) }
                .tableName(MESSAGE_TABLE)
                .key(mapOf(
                    "conversationId" to AttributeValue.builder().s(conversationId).build(),
                    "messageId" to AttributeValue.builder().s(messageId).build()
                ))
                .build()
        )
        Unit
    }

    /** One whole message. */
    suspend fun getMessage(conversationId: String, messageId: String): Message? = readMessage(conversationId, messageId, attributes = null)

    /**
     * One message as a thread sends and folds it ([forThread]): without its system prompt, memories and usage, and
     * with no more of its logs than the replay names. A thread reads one after the other and counts what it keeps.
     * Null only when the table, read as it is now, has no such message.
     */
    suspend fun getThreadMessage(conversationId: String, messageId: String): Message? =
        (readMessage(conversationId, messageId, THREAD_ATTRIBUTES) ?: readMessage(conversationId, messageId, THREAD_ATTRIBUTES, consistent = true))?.forThread()

    /**
     * The ids of the messages that lead to [child], newest first, as far as they are among the [NEWEST_MESSAGES] before it in the message
     * index. None while the index isn't filled: it would be read through the table then.
     */
    suspend fun getThreadIdsBefore(conversationId: String, child: Message): List<String> {
        val before = child.sequence?.takeIf { it > 0 && sequenceIndex.isFilled() } ?: return emptyList()
        val heads = sequenceIndex.newest(conversationId, NEWEST_MESSAGES, before = before).associateBy { it.messageId }
        return generateSequence(child.previousMessageId?.let(heads::get)) { it.previousMessageId?.let(heads::get) }
            .take(heads.size).map { it.messageId }.toList()
    }

    /** Messages as [getThreadMessage] reads them, in no order; one that isn't stored is absent. The caller asks for as many as it has room for at 400 KB each. */
    suspend fun getThreadMessages(conversationId: String, messageIds: List<String>): List<Message> =
        rowsById(conversationId, messageIds, THREAD_ATTRIBUTES).rows.mapNotNull { itemToMessage(it + NO_SYSTEM_PROMPT)?.forThread() }

    /** The message [child] follows when the one it names isn't stored ([MissingParent]), as a thread sends it. */
    suspend fun getThreadMessageBefore(conversationId: String, child: Message): Message? =
        getParentBefore(conversationId, MessageHead.of(child, usageOf = ""))?.let { getThreadMessage(conversationId, it.messageId) }

    /** The message [child] follows when the one it names isn't stored ([MissingParent]), without its content; only one that [isAmong] those it may follow. */
    suspend fun getParentBefore(conversationId: String, child: MessageHead, isAmong: (MessageHead) -> Boolean = { true }): MessageHead? {
        val near = if (child.sequence > 0) sequenceIndex.newest(conversationId, NEWEST_MESSAGES, before = child.sequence) else null
        return findParent(conversationId, child, child.previousMessageId, near, isAmong)
    }

    /** About as many heads as one read of the message index lists, those numbered just below [before], in no order to rely on. */
    suspend fun getHeadsBefore(conversationId: String, before: Int): List<MessageHead> = sequenceIndex.newest(conversationId, PAGE_ROWS, before)

    /**
     * What [child], or for null a prompt that isn't stored yet, follows when the message [named] isn't stored ([MissingParent]): looked for
     * among [near], the newest [NEWEST_MESSAGES] messages it can follow, and in the whole conversation when that is longer and they don't
     * have the prompt that [named] answered. Without [near], as for a child without a number, in the whole conversation.
     */
    internal suspend fun findParent(conversationId: String, child: MessageHead?, named: String?, near: List<MessageHead>?, isAmong: (MessageHead) -> Boolean = { true }): MessageHead? {
        val missing = MissingParent(child, named)
        fun offer(head: MessageHead) { if (isAmong(head)) missing.offer(head) }
        near?.forEach(::offer)
        if (near == null || near.size >= NEWEST_MESSAGES && missing.prompt == null) messageHeads(conversationId, usageOf = "").collect { offer(it) }
        return missing.found
    }

    private suspend fun readMessage(
        conversationId: String, messageId: String, attributes: List<String>?, consistent: Boolean = false,
    ): Message? = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(MESSAGE_TABLE)
                .key(mapOf(CONVERSATION_ID_KEY to s(conversationId), MESSAGE_ID_SORT_KEY to s(messageId)))
                .consistentRead(consistent)
                .apply { attributes?.let { names -> projectionExpression(names.joinToString { "#$it" }); expressionAttributeNames(names.associateBy { "#$it" }) } }
                .build()
        )
        response.item()?.takeIf { it.isNotEmpty() }?.let { itemToMessage(if (attributes == null) it else it + NO_SYSTEM_PROMPT) }
    }

    /** Whole messages as they are now, in no order; one that is gone is absent. The caller asks for as many as it has room for at 400 KB each. */
    suspend fun getMessages(conversationId: String, messageIds: List<String>): List<Message> =
        rowsById(conversationId, messageIds, attributes = null, consistent = true).rows.mapNotNull { itemToMessage(mapOf(NO_SYSTEM_PROMPT) + it) }

    /**
     * Every message of the conversation as opening it shows them, in messageId order: a Query on the table
     * key (PK conversationId), about 1 MB at a time, without the system prompts, the tool exchanges and what only the
     * sync reads. The caller counts what it keeps ([ConversationReads.gather]).
     */
    fun messagesToOpen(conversationId: String): Flow<Message> = dynamoDbClient.queryPages(
        QueryRequest.builder()
            .tableName(MESSAGE_TABLE)
            .keyConditionExpression("#conversationId = :cid")
            .projectionExpression(OPENED_ATTRIBUTES.joinToString { "#$it" })
            .expressionAttributeNames(OPENED_ATTRIBUTES.associateBy { "#$it" })
            .expressionAttributeValues(mapOf(":cid" to s(conversationId)))
            .limit(PAGE_ROWS)
            .build()
    ).transform { page -> page.items().forEach { row -> itemToMessage(row + NO_SYSTEM_PROMPT)?.let { emit(it) } } }

    /** Every message of the conversation without its content, in no order to rely on ([MessageSequenceIndex.heads]), or those numbered [from] on; usage only on [usageOf]'s replies. */
    fun messageHeads(conversationId: String, usageOf: String, from: Int? = null): Flow<MessageHead> = sequenceIndex.heads(conversationId, usageOf, from)

    /** [messageHeads] a page at a time, up to the message numbered [to], with everyone's usage. */
    fun messageHeadPages(conversationId: String, from: Int? = null, to: Int? = null): Flow<MessageSequenceIndex.Page> = sequenceIndex.pages(conversationId, usageOf = null, from, to)

    /** The totals kept of a chat's oldest turns. */
    val chatTotals = ChatTotalsRepository(dynamoDbClient)

    /**
     * The conversation's newest messages without their content, in its order, [NEWEST_MESSAGES] at least while it has as many: the end of
     * the message index, and those its row names ([recent], [ConversationHead.recentMessageIds]) that the index doesn't list yet. As many rows are read
     * however long the conversation is; only while its index isn't filled is it read through.
     */
    suspend fun getNewestMessages(conversationId: String, recent: List<String>): List<MessageHead> {
        val listed = sequenceIndex.newest(conversationId, NEWEST_MESSAGES)
        val late = recent - listed.mapTo(mutableSetOf()) { it.messageId }
        return (listed + if (late.isEmpty()) emptyList() else getMessageHeads(conversationId, late, usageOf = ""))
            .sortedWith(chatOrder({ it.sequence }, { it.createdAt }, { it.messageId }))
    }

    /** Whether the conversation takes more than [bytes] in the table: a Query on the table key that stops once it has read as much. */
    suspend fun storesMoreThan(conversationId: String, bytes: Long): Boolean {
        var read = 0.0
        dynamoDbClient.queryPages(
            QueryRequest.builder()
                .tableName(MESSAGE_TABLE)
                .keyConditionExpression("#conversationId = :cid")
                .projectionExpression("#messageId")
                .expressionAttributeNames(listOf(CONVERSATION_ID_KEY, "messageId").associateBy { "#$it" })
                .expressionAttributeValues(mapOf(":cid" to s(conversationId)))
                .returnConsumedCapacity(ReturnConsumedCapacity.TOTAL)
                .build()
        ).takeWhile { page ->
            read += (page.consumedCapacity()?.capacityUnits() ?: 0.0) * EVENTUAL_READ_UNIT_BYTES
            read <= bytes
        }.collect()
        return read > bytes
    }

    /** The heads of [messageIds], read from the table as they are now; one that is gone is absent. */
    suspend fun getMessageHeads(conversationId: String, messageIds: List<String>, usageOf: String): List<MessageHead> =
        rowsById(conversationId, messageIds, MessageHead.ATTRIBUTES, consistent = true).rows.mapNotNull { MessageHead.of(it, usageOf) }

    /** The head of [messageId]; null only when the table, read as it is now, has no such message. */
    suspend fun getMessageHead(conversationId: String, messageId: String, usageOf: String): MessageHead? =
        rowsById(conversationId, listOf(messageId), MessageHead.ATTRIBUTES).rows.firstNotNullOfOrNull { MessageHead.of(it, usageOf) }

    /** A message as opening its conversation shows it, and the bytes those parts of it take in the table. */
    class MessageToOpen(val message: Message, val storedBytes: Long)

    /** [messagesToOpen] for [messageIds] only, in no order; one that is gone is absent. The caller asks for as many as it has room for at 400 KB each. */
    suspend fun getMessagesToOpen(conversationId: String, messageIds: List<String>): List<MessageToOpen> =
        rowsById(conversationId, messageIds, OPENED_ATTRIBUTES).rows.mapNotNull { row ->
            itemToMessage(row + NO_SYSTEM_PROMPT)?.let { MessageToOpen(it, row.storedBytes()) }
        }

    /** Messages as learning reads them, without their logs, tools and system prompt, as they are now, in no order; one that is gone is absent. The caller asks for as many as it has room for at 400 KB each. */
    suspend fun getMessagesToLearn(conversationId: String, messageIds: List<String>): List<Message> =
        rowsById(conversationId, messageIds, LEARNED_ATTRIBUTES, consistent = true).rows.mapNotNull { itemToMessage(it + NO_SYSTEM_PROMPT) }

    /** The bytes [message] will take in the table. */
    fun storedBytes(message: Message): Long = messageItem(message, preserveCreatedAt = false).storedBytes()

    /** The bytes [messageIds] take in the table, as DynamoDB counts what it reads of them. */
    suspend fun getStoredBytes(conversationId: String, messageIds: List<String>): Long =
        rowsById(conversationId, messageIds, listOf("messageId"), consistent = true).readBytes

    /** Some messages' texts by id, and the bytes DynamoDB read for them, which are the whole rows'. */
    class MessageTexts(val byId: Map<String, String>, val readBytes: Long)

    /** The texts of [messageIds]; one that is gone is absent. The caller asks for as many as it has room for at 400 KB each. */
    suspend fun getTexts(conversationId: String, messageIds: List<String>): MessageTexts {
        val read = rowsById(conversationId, messageIds, listOf("messageId", "text"))
        return MessageTexts(textsOf(read.rows), read.readBytes)
    }

    /** The texts of every prompt of the conversation, in no order: a Query on the table key that reads all of it, 1 MB a page, and brings the prompts only. */
    fun promptTexts(conversationId: String): Flow<MessageTexts> = dynamoDbClient.queryPages(
        QueryRequest.builder()
            .tableName(MESSAGE_TABLE)
            .keyConditionExpression("#conversationId = :cid")
            .filterExpression("#role = :user")
            .projectionExpression("#messageId, #text")
            .expressionAttributeNames(listOf(CONVERSATION_ID_KEY, "role", "messageId", "text").associateBy { "#$it" })
            .expressionAttributeValues(mapOf(":cid" to s(conversationId), ":user" to s(MessageHead.USER)))
            .returnConsumedCapacity(ReturnConsumedCapacity.TOTAL)
            .build()
    ).map { page -> MessageTexts(textsOf(page.items()), ((page.consumedCapacity()?.capacityUnits() ?: 0.0) * EVENTUAL_READ_UNIT_BYTES).toLong()) }

    private fun textsOf(rows: List<Map<String, AttributeValue>>): Map<String, String> =
        rows.mapNotNull { row -> (row["messageId"]?.s() ?: return@mapNotNull null) to (row["text"]?.s() ?: return@mapNotNull null) }.toMap()

    private class RowsById(val rows: List<Map<String, AttributeValue>>, val readBytes: Long)

    /**
     * The [attributes] (null: all) of some messages: a BatchGetItem on the table key. What it doesn't bring is read again one by one and
     * consistently, because a message left out would be missing from an answer that looks whole: it can be too new for the replica that
     * answered, or DynamoDB had no capacity for it (which then fails the read). What a [consistent] one had capacity for and didn't bring isn't there.
     */
    private suspend fun rowsById(
        conversationId: String, messageIds: List<String>, attributes: List<String>?, consistent: Boolean = false,
    ): RowsById = withContext(Dispatchers.IO) {
        val names = attributes?.associateBy { "#$it" }
        val projection = names?.keys?.joinToString()
        fun key(id: String) = mapOf(CONVERSATION_ID_KEY to s(conversationId), MESSAGE_ID_SORT_KEY to s(id))
        val rows = mutableListOf<Map<String, AttributeValue>>()
        var units = 0.0
        for (chunk in messageIds.distinct().chunked(MAX_BATCH_GET)) {
            val answer = dynamoDbClient.batchGetItem(
                BatchGetItemRequest.builder()
                    .requestItems(mapOf(
                        MESSAGE_TABLE to KeysAndAttributes.builder().keys(chunk.map(::key)).projectionExpression(projection)
                            .expressionAttributeNames(names).consistentRead(consistent).build()
                    ))
                    .returnConsumedCapacity(ReturnConsumedCapacity.TOTAL)
                    .build()
            )
            val found = answer.responses()[MESSAGE_TABLE].orEmpty()
            units += answer.consumedCapacity().sumOf { it.capacityUnits() ?: 0.0 }
            rows += found
            val ids = found.mapNotNullTo(mutableSetOf()) { it[MESSAGE_ID_SORT_KEY]?.s() }
            val missing = if (consistent) answer.unprocessedKeys()[MESSAGE_TABLE]?.keys().orEmpty().mapNotNull { it[MESSAGE_ID_SORT_KEY]?.s() } else chunk - ids
            for (id in missing) {
                val one = dynamoDbClient.getItem(
                    GetItemRequest.builder().tableName(MESSAGE_TABLE).key(key(id)).projectionExpression(projection)
                        .expressionAttributeNames(names).consistentRead(true).returnConsumedCapacity(ReturnConsumedCapacity.TOTAL).build()
                )
                units += one.consumedCapacity()?.capacityUnits() ?: 0.0
                one.item()?.takeIf { it.isNotEmpty() }?.let { rows += it }
            }
        }
        RowsById(rows, (units * if (consistent) EVENTUAL_READ_UNIT_BYTES / 2 else EVENTUAL_READ_UNIT_BYTES).toLong())
    }

    /**
     * Returns once the message index lists all [count] messages of a conversation whose copies were just written, so its first
     * opening shows them; gives up after [LISTED_WITHIN] or when the index can't be read, since the copies are there either way. Nothing to
     * wait for while the index isn't read.
     */
    suspend fun awaitListed(conversationId: String, count: Int) {
        if (!sequenceIndex.isFilled()) return
        val listed = try {
            withTimeoutOrNull(LISTED_WITHIN) {
                var pause = 20.milliseconds
                while (messageHeads(conversationId, usageOf = "").count() < count) {
                    delay(pause)
                    pause = (pause * 2).coerceAtMost(500.milliseconds)
                }
                true
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("Could not ask what the message index lists of conversation $conversationId", e.redactedForLog())
            null
        }
        if (listed == null) {
            Metrics.count("conversation_index_lag_total")
            logger.warn("The message index doesn't list all $count messages of conversation $conversationId yet")
        }
    }

    /** Each message whose learned-facts list names [memoryId], with that list; read on [customerId]'s share. */
    suspend fun getLearnedFactsNaming(conversationId: String, memoryId: String, customerId: String): Map<String, String> {
        val found = mutableMapOf<String, String>()
        forEachRow(
            conversationId, listOf("messageId", "learnedFactsJson"),
            filter = "contains(#learnedFactsJson, :memory)", values = mapOf(":memory" to s(memoryId)),
            contentFor = customerId,
        ) { row -> found[row["messageId"]?.s() ?: return@forEachRow] = row["learnedFactsJson"]?.s() ?: return@forEachRow }
        return found
    }

    /** Hands [each] every message's text, a page at a time, on [customerId]'s share; none is kept. */
    suspend fun forEachText(conversationId: String, customerId: String, each: (String) -> Unit) {
        forEachRow(conversationId, listOf("text"), contentFor = customerId) { row -> row["text"]?.s()?.let(each) }
    }

    /**
     * Hands [each] the [attributes] of every message of the conversation, a page at a time: a Query
     * on the table key (PK conversationId), charged for the whole rows whatever it projects. [contentFor] is whom a read of attributes
     * that carry text is for: a page can be DynamoDB's whole 1 MB, so it counts towards their share
     * ([ConversationReads]) while it is read; a page of ids and numbers is small.
     */
    private suspend fun forEachRow(
        conversationId: String,
        attributes: List<String>,
        filter: String? = null,
        values: Map<String, AttributeValue> = emptyMap(),
        contentFor: String? = null,
        each: (Map<String, AttributeValue>) -> Unit,
    ) {
        val request = QueryRequest.builder()
            .tableName(MESSAGE_TABLE)
            .keyConditionExpression("#conversationId = :cid")
            .projectionExpression(attributes.joinToString { "#$it" })
            .expressionAttributeNames((attributes + "conversationId").distinct().associateBy { "#$it" })
            .expressionAttributeValues(mapOf(":cid" to s(conversationId)) + values)
            .apply {
                filter?.let { filterExpression(it) }
            }
            .limit(PAGE_ROWS)
            .build()
        suspend fun read() = withContext(Dispatchers.IO) {
            var page = request
            while (true) {
                val response = dynamoDbClient.query(page)
                response.items().forEach(each)
                page = request.toBuilder().exclusiveStartKey(response.nextKey() ?: break).build()
            }
        }
        if (contentFor == null) read()
        else reads.leased(contentFor) {
            val lease = reads.current()!!
            val before = lease.held
            try {
                lease.add(ConversationReads.PAGE_HEAP_BYTES)
                read()
            } finally {
                lease.settle(before)
            }
        }
    }

    /** Some of a conversation's messages, and where to read on: after [next], or nowhere when null. */
    class MessagesPage<T>(val messages: List<T>, val heapBytes: Long, val readBytes: Long, val next: String?)

    /**
     * What [pick] makes of the conversation's messages after [after] (from the first when null), none of one it answers null for, in
     * messageId order, until they take [heapBytes] or [readBytes] were read; the first one always
     * comes, so a caller that reads on from [MessagesPage.next] gets through a conversation of any
     * size. [take] counts each before it is kept. [consistent] answers every message written before
     * the call, at twice the read capacity.
     */
    suspend fun <T : Any> getMessagesPage(
        conversationId: String, after: String?, heapBytes: Long, readBytes: Long, take: (Long) -> Unit, consistent: Boolean, pick: (Message) -> T?,
    ): MessagesPage<T> = withContext(Dispatchers.IO) { readMessagesPage(conversationId, after, heapBytes, readBytes, take, consistent, pick) }

    private fun <T : Any> readMessagesPage(
        conversationId: String, after: String?, heapBytes: Long, readBytes: Long, take: (Long) -> Unit, consistent: Boolean, pick: (Message) -> T?,
    ): MessagesPage<T> {
        val unitBytes = if (consistent) EVENTUAL_READ_UNIT_BYTES / 2 else EVENTUAL_READ_UNIT_BYTES
        val messages = mutableListOf<T>()
        var heap = 0L
        var read = 0L
        var last = after
        while (true) {
            val response = dynamoDbClient.query(
                QueryRequest.builder()
                    .tableName(MESSAGE_TABLE)
                    .keyConditionExpression("conversationId = :cid")
                    .expressionAttributeValues(mapOf(":cid" to s(conversationId)))
                    .consistentRead(consistent)
                    .returnConsumedCapacity(ReturnConsumedCapacity.TOTAL)
                    .limit(PAGE_ROWS)
                    .apply { last?.let { exclusiveStartKey(mapOf(CONVERSATION_ID_KEY to s(conversationId), MESSAGE_ID_SORT_KEY to s(it))) } }
                    .build()
            )
            for (row in response.items()) {
                val message = itemToMessage(row)?.let(pick)
                if (message != null) {
                    val weight = HeapWeight.ofRow(row)
                    if (messages.isNotEmpty() && heap + weight > heapBytes) return MessagesPage(messages, heap, read, last)
                    take(weight)
                    messages += message
                    heap += weight
                }
                last = row[MESSAGE_ID_SORT_KEY]?.s()
            }
            read += ((response.consumedCapacity()?.capacityUnits() ?: 0.0) * unitBytes).toLong()
            last = response.nextKey()?.get(MESSAGE_ID_SORT_KEY)?.s() ?: return MessagesPage(messages, heap, read, null)
            if (heap >= heapBytes || read >= readBytes) return MessagesPage(messages, heap, read, last)
        }
    }

    /**
     * @param preserveCreatedAt keep [Message.createdAt] instead of stamping now —
     * fork copies must keep the original turn's time, not the fork's.
     */
    /** A message's row as stored; [preserveCreatedAt] keeps [Message.createdAt] instead of stamping now. */
    private fun messageItem(message: Message, preserveCreatedAt: Boolean): Map<String, AttributeValue> =
        withTimestamps(
            mutableMapOf(
                CONVERSATION_ID_KEY to AttributeValue.builder()
                    .s(message.conversationId)
                    .build(),

                MESSAGE_ID_SORT_KEY to AttributeValue.builder()
                    .s(message.messageId)
                    .build(),

                CUSTOMER_ID_KEY to AttributeValue.builder()
                    .s(message.customerId)
                    .build(),

                "sequence" to AttributeValue.builder()
                    .n(message.sequence?.toString() ?: "0")
                    .build(),

                "client" to AttributeValue.builder()
                    .s(message.client)
                    .build(),

                "aiConfig" to aiConfigToAttributeValue(message.aiConfig),

                "role" to AttributeValue.builder()
                    .s(message.role)
                    .build(),

                "text" to AttributeValue.builder()
                    .s(message.text)
                    .build(),

                "systemPrompt" to AttributeValue.builder()
                    .s(message.systemPrompt)
                    .build(),

                "previousMessageId" to AttributeValue.builder()
                    .s(message.previousMessageId ?: "")
                    .build(),

                "instructionId" to AttributeValue.builder()
                    .s(message.instructionId ?: "")
                    .build(),

                "instructionVersion" to AttributeValue.builder()
                    .s(message.instructionVersion ?: "")
                    .build()
            ).also { map ->
                if (message.attachments.isNotEmpty()) {
                    map["attachments"] = attachmentsToAttributeValue(message.attachments)
                }
                message.toolCallsJson?.let {
                    map["toolCallsJson"] = AttributeValue.builder().s(it).build()
                }
                message.toolResultsJson?.let {
                    map["toolResultsJson"] = AttributeValue.builder().s(it).build()
                }
                message.webSourcesJson?.let {
                    map["webSourcesJson"] = AttributeValue.builder().s(it).build()
                }
                message.inputTokens?.let {
                    map["inputTokens"] = AttributeValue.builder().n(it.toString()).build()
                }
                message.outputTokens?.let {
                    map["outputTokens"] = AttributeValue.builder().n(it.toString()).build()
                }
                message.totalTokens?.let {
                    map["totalTokens"] = AttributeValue.builder().n(it.toString()).build()
                }
                message.tokensReadFromCache?.let {
                    map["tokensReadFromCache"] = AttributeValue.builder().n(it.toString()).build()
                }
                message.tokensWrittenToCache?.let {
                    map["tokensWrittenToCache"] = AttributeValue.builder().n(it.toString()).build()
                }
                message.reasoningTokens?.let {
                    map["reasoningTokens"] = AttributeValue.builder().n(it.toString()).build()
                }
                message.audioInputTokens?.let {
                    map["audioInputTokens"] = AttributeValue.builder().n(it.toString()).build()
                }
                message.audioOutputTokens?.let {
                    map["audioOutputTokens"] = AttributeValue.builder().n(it.toString()).build()
                }
                if (message.extraTokens.isNotEmpty()) {
                    map["extraTokens"] = AttributeValue.builder()
                        .m(message.extraTokens.mapValues { (_, n) -> AttributeValue.builder().n(n.toString()).build() })
                        .build()
                }
                message.costUsd?.let {
                    map["costUsd"] = AttributeValue.builder().n(it.toString()).build()
                }
                message.reasoningCostUsd?.let {
                    map["reasoningCostUsd"] = AttributeValue.builder().n(it.toString()).build()
                }
                if (message.usageByModel.isNotEmpty()) {
                    map["usageByModelJson"] = AttributeValue.builder()
                        .s(usageSharesJson.encodeToString(message.usageByModel.map { it.toCostShare() }))
                        .build()
                }
                message.activityJson?.let {
                    map["activityJson"] = AttributeValue.builder().s(it).build()
                }
                message.stopReason?.let {
                    map["stopReason"] = AttributeValue.builder().s(it).build()
                }
                message.errorJson?.let {
                    map["errorJson"] = AttributeValue.builder().s(it).build()
                }
                message.developerKeyId?.let {
                    map["developerKeyId"] = AttributeValue.builder().s(it).build()
                }
                message.learnedFactsJson?.let {
                    map["learnedFactsJson"] = AttributeValue.builder().s(it).build()
                }
                if (message.contextSnapshot) {
                    map[CONTEXT_SNAPSHOT_FLAG] = AttributeValue.builder().bool(true).build()
                }
                message.forkedFromMessageId?.let {
                    map[FORKED_FROM_MESSAGE_ID] = AttributeValue.builder().s(it).build()
                }
                message.syncSeq?.let {
                    map[SYNC_SEQ_KEY] = AttributeValue.builder().n(it.toString()).build()
                }
            }
        ).let { stamped ->
            if (preserveCreatedAt && message.createdAt != null) {
                stamped + ("createdAt" to AttributeValue.builder().s(message.createdAt).build())
            } else stamped
        }

    /**
     * Stores [message] while its conversation is live, and refuses it
     * ([ConversationRefusedException.deleted]) once the conversation was deleted. One transaction
     * checks the row and writes the message, so a deletion comes either before it, and nothing is
     * stored, or after it, and removes the message with the others. The row is [owner]'s; without
     * one it is the author's own or, for someone the conversation is shared with, its owner's.
     */
    suspend fun createMessage(
        message: Message,
        preserveCreatedAt: Boolean = false,
        owner: String? = null,
        /** The message is stored already, in another place of its conversation that totals kept of it may count. */
        moves: Boolean = false
    ) = withContext(Dispatchers.IO) {
        try {
            val stored = try {
                val item = messageItem(message, preserveCreatedAt)
                putInLiveConversation(item, owner ?: message.customerId, message.conversationId, moves) ||
                    (owner == null && otherOwnerOf(message)?.let { putInLiveConversation(item, it, message.conversationId, moves) } == true)
            } finally {
                // Skipped for preserveCreatedAt copies (conversation forks) —
                // those replay an already-counted historical message, so counting
                // them again would double-count it. A reply that is refused or
                // can't be stored counts too: its model was paid.
                if (!preserveCreatedAt) countUsage(message)
            }

            if (stored) logger.info("Saved message for conversation {} to DynamoDB", message.conversationId)
            if (!stored) throw ConversationRefusedException.deleted()
        } catch (e: ConversationRefusedException) {
            throw e
        } catch (e: Exception) {
            logger.error("Failed to create Message in DynamoDB", e)
            throw e
        }
    }

    /**
     * Stores copies of messages that were saved before: they keep their times and count no usage. What DynamoDB has no capacity for at the
     * moment is written again, more and more slowly, until all are there; it gives up once [COPY_ATTEMPTS] in a row stored none.
     * Their conversation is [owner]'s, whoever wrote them.
     */
    suspend fun createCopies(owner: String, copies: List<Message>) =
        writeMessages(copies, IndexWrite.Of(owner)) { copy -> WriteRequest.builder().putRequest(PutRequest.builder().item(copyItem(copy)).build()).build() }

    /** Deletes the copies [messageIds] of [conversationId], whose deletion overtook them, as many as there are, in the way [createCopies] writes them. */
    suspend fun deleteCopies(conversationId: String, messageIds: List<String>) = writeMessages(messageIds, IndexWrite.DeletedByJob) { id ->
        WriteRequest.builder().deleteRequest { it.key(mapOf(CONVERSATION_ID_KEY to s(conversationId), MESSAGE_ID_SORT_KEY to s(id))) }.build()
    }

    private suspend fun <T> writeMessages(all: List<T>, index: IndexWrite, request: (T) -> WriteRequest) = withContext(Dispatchers.IO) {
        for (batch in all.chunked(MAX_BATCH_WRITE)) {
            var left = batch.map(request)
            var attempts = 0
            while (left.isNotEmpty()) {
                if (attempts > 0) delay((COPY_PAUSE * (1 shl minOf(attempts, 6))))
                val before = left.size
                try {
                    left = dynamoDbClient.batchWriteItem(
                        BatchWriteItemRequest.builder().requestItems(mapOf(MESSAGE_TABLE to left)).overrideConfiguration { it.indexed(index) }.build()
                    )
                        .unprocessedItems()[MESSAGE_TABLE].orEmpty()
                } catch (e: DynamoDbException) {
                    if (!e.isThrottlingException) throw e
                }
                attempts = if (left.size < before) 1 else attempts + 1
                check(attempts < COPY_ATTEMPTS) { "DynamoDB took no more copies" }
            }
        }
    }

    /**
     * A copy's row. A message can fill its row to the last byte, and its copy must fit one too. So a copy without room for more goes
     * without the id of its source, which only knowledge search uses, to leave out the source of a reply the prompt already holds; and its
     * time is cut to the second, for a number in the sync that may be longer than the source's.
     */
    private fun copyItem(copy: Message): Map<String, AttributeValue> {
        val item = messageItem(copy, preserveCreatedAt = true)
        if (item.storedBytes() <= LARGEST_ROW_BYTES - COPY_NUMBER_BYTES) return item
        return item - FORKED_FROM_MESSAGE_ID + ("updatedAt" to s(Instant.now().truncatedTo(ChronoUnit.SECONDS).toString()))
    }

    /** Adds the cost and tokens of [message] to its customer's usage. Best effort: a failure here never fails the message's save. */
    suspend fun countUsage(message: Message) {
        try {
            usageRollupRepository.incrementLlmUsage(message)
        } catch (e: Exception) {
            logger.warn("Failed to record usage rollup for message {}", message.messageId, e)
        }
    }

    /** Writes the message [item] if [owner]'s row of [conversationId] is live, both in one transaction, and with it ends the chat's totals if it [moves]; false if it isn't. */
    private fun putInLiveConversation(item: Map<String, AttributeValue>, owner: String, conversationId: String, moves: Boolean): Boolean {
        val live = ConditionCheck.builder()
            .tableName(CONVERSATION_TABLE)
            .key(conversationKey(owner, conversationId))
            .conditionExpression(LIVE_ROW)
            .expressionAttributeNames(LIVE_ROW_NAMES)
            .build()
        val put = Put.builder().tableName(MESSAGE_TABLE).item(item).build()
        return try {
            dynamoDbClient.transactWriteItems(
                TransactWriteItemsRequest.builder()
                    .transactItems(
                        listOfNotNull(
                            TransactWriteItem.builder().conditionCheck(live).build(),
                            TransactWriteItem.builder().put(put).build(),
                            if (moves) chatTotals.resetItem(owner, conversationId) else null
                        )
                    )
                    .build()
            )
            true
        } catch (e: TransactionCanceledException) {
            if (e.cancellationReasons().any { it.code() == "ConditionalCheckFailed" }) false else throw e
        }
    }

    /** Who owns [message]'s conversation when its author doesn't; null when they do or nobody does. */
    private suspend fun otherOwnerOf(message: Message): String? =
        getConversationById(message.conversationId, askedBy = message.customerId)?.customerId?.takeIf { it != message.customerId }

    private fun itemToMessage(item: Map<String, AttributeValue>): Message? {
        // The message index has neither: were a row without one no message, its turn would be in the outline and on no page.
        val text = item["text"]?.s().orEmpty()
        val client = item["client"]?.s().orEmpty()
        val sequenceStr = item["sequence"]?.n() ?: return null
        val role = item["role"]?.s() ?: return null
        val customerId = item["customerId"]?.s() ?: return null
        val systemPrompt = item["systemPrompt"]?.s() ?: return null

        val previousMessageId = item["previousMessageId"]?.s()
        val instructionId = item["instructionId"]?.s()?.takeIf { it.isNotBlank() }
        val instructionVersion = item["instructionVersion"]?.s()?.takeIf { it.isNotBlank() }

        val sequence = sequenceStr.toIntOrNull() ?: return null

        val aiConfigAttr = item["aiConfig"] ?: return null
        val aiConfig = attributeValueToAiConfig(aiConfigAttr)

        val inputTokens = item["inputTokens"]?.n()?.toIntOrNull()
        val outputTokens = item["outputTokens"]?.n()?.toIntOrNull()
        val totalTokens = item["totalTokens"]?.n()?.toIntOrNull()
        val tokensReadFromCache = item["tokensReadFromCache"]?.n()?.toIntOrNull()

        return Message(
            messageId = item["messageId"]?.s() ?: return null,
            conversationId = item["conversationId"]?.s() ?: return null,
            text = text,
            attachments = attributeValueToAttachments(item["attachments"]),
            toolCallsJson = item["toolCallsJson"]?.s()?.takeIf { it.isNotBlank() },
            toolResultsJson = item["toolResultsJson"]?.s()?.takeIf { it.isNotBlank() },
            webSourcesJson = item["webSourcesJson"]?.s()?.takeIf { it.isNotBlank() },
            client = client,
            role = role,
            customerId = customerId,
            sequence = sequence,
            systemPrompt = systemPrompt,
            aiConfig = aiConfig,
            previousMessageId = previousMessageId,
            instructionId = instructionId,
            instructionVersion = instructionVersion,
            inputTokens = inputTokens,
            outputTokens = outputTokens,
            totalTokens = totalTokens,
            tokensReadFromCache = tokensReadFromCache,
            tokensWrittenToCache = item["tokensWrittenToCache"]?.n()?.toIntOrNull(),
            reasoningTokens = item["reasoningTokens"]?.n()?.toIntOrNull(),
            audioInputTokens = item["audioInputTokens"]?.n()?.toIntOrNull(),
            audioOutputTokens = item["audioOutputTokens"]?.n()?.toIntOrNull(),
            extraTokens = item["extraTokens"]?.m()
                ?.mapNotNull { (name, value) -> value.n()?.toLongOrNull()?.let { name to it } }
                ?.toMap()
                .orEmpty(),
            costUsd = item["costUsd"]?.n()?.toDoubleOrNull(),
            reasoningCostUsd = item["reasoningCostUsd"]?.n()?.toDoubleOrNull(),
            usageByModel = storedShares(item).map { it.toModelShare() },
            learnedFactsJson = item["learnedFactsJson"]?.s(),
            activityJson = item["activityJson"]?.s()?.takeIf { it.isNotBlank() },
            stopReason = item["stopReason"]?.s()?.takeIf { it.isNotBlank() },
            errorJson = item["errorJson"]?.s()?.takeIf { it.isNotBlank() },
            developerKeyId = item["developerKeyId"]?.s(),
            contextSnapshot = item[CONTEXT_SNAPSHOT_FLAG]?.bool() == true,
            forkedFromMessageId = item[FORKED_FROM_MESSAGE_ID]?.s()?.takeIf { it.isNotBlank() },
            createdAt = item["createdAt"]?.s(),
            updatedAt = item["updatedAt"]?.s(),
            syncSeq = item[SYNC_SEQ_KEY]?.n()?.toLongOrNull()
        )
    }

    // ─── Build sync ──────────────────────────────────────────────────────────

    /** A conversation's synced fields, as a Mac pushes them, and the space the row is in. */
    data class SyncedConversation(
        val conversationId: String,
        val title: String?,
        val projectId: String?,
        val lastReadAt: String?,
        val lastReplyAt: String? = null,
        val agentId: String?,
        val client: String,
        val createdAt: String,
        val updatedAt: String,
        val space: Space = Space.BUILD,
    )

    /**
     * A page of synced rows of one space, each the table's whole row, and where the next page
     * starts. [keys] holds each row's place in the listing it came from, so a caller can also read
     * on from after any of them. [numbers] holds, by conversation, the numbers a listing by number
     * found them at, those gone since included: a row is read after it was listed, so its own number
     * may be a later one.
     */
    class BuildRowsPage(
        val rows: List<Map<String, AttributeValue>>,
        val nextKey: Map<String, AttributeValue>?,
        val keys: List<Map<String, AttributeValue>> = emptyList(),
        private val numbers: Map<String, Long> = emptyMap(),
    ) {
        /** The number [row] was listed at. */
        fun numberOf(row: Map<String, AttributeValue>): Long = numbers.getValue(row.getValue(CONVERSATION_ID_KEY).s())

        /** The highest number listed; null when nothing was. */
        val lastNumber: Long? get() = numbers.values.maxOrNull()
    }

    private fun requireSync(): BuildSyncSequenceRepository = syncSequence ?: error("Build sync is not configured")

    /** Asks the update for the row as written, so the sync can stamp it; nothing when sync isn't configured. */
    private fun UpdateItemRequest.Builder.returningBuildRow(): UpdateItemRequest.Builder =
        if (syncSequence != null) returnValues(ReturnValue.ALL_NEW) else this

    /**
     * Stamps the row the update wrote for the sync: a build row is numbered with [clocks] set to
     * now; a chat row has [clocks] set to now and, with [touch], its activity (updatedAt) moved to
     * now, which is how the pull's time feed sees a chat change. A pin or a rename touches; a read
     * mark or an unassignment doesn't, so opening a chat or deleting a project doesn't reorder the
     * history list.
     */
    private suspend fun UpdateItemResponse.stampSynced(customerId: String, conversationId: String, vararg clocks: String, touch: Boolean = false) {
        if (syncSequence == null) return
        if (spaceOf(attributes()) == Space.BUILD) stampBuildRow(customerId, conversationId, attributes(), *clocks)
        else stampChatRow(customerId, conversationId, clocks.toSet(), touch)
    }

    /** Sets a chat row's sync [clocks] (and, with [touch], its updatedAt) to now. Best effort: the row's own write stands. */
    private suspend fun stampChatRow(customerId: String, conversationId: String, clocks: Set<String>, touch: Boolean) {
        if (clocks.isEmpty() && !touch) return
        try {
            val now = Instant.now().toString()
            val names = mutableMapOf("#cid" to CONVERSATION_ID_KEY)
            val sets = mutableListOf<String>()
            (clocks + (if (touch) setOf("updatedAt") else emptySet())).forEachIndexed { i, clock -> names["#c$i"] = clock; sets += "#c$i = :now" }
            withContext(Dispatchers.IO) {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(CONVERSATION_TABLE)
                        .key(conversationKey(customerId, conversationId))
                        .updateExpression("SET ${sets.joinToString(", ")}")
                        .conditionExpression("attribute_exists(#cid)")
                        .expressionAttributeNames(names)
                        .expressionAttributeValues(mapOf(":now" to s(now)))
                        .build()
                )
            }
        } catch (e: ConditionalCheckFailedException) {
        } catch (e: Exception) {
            logger.error("Sync: could not stamp conversation $conversationId", e)
        }
    }

    /**
     * Numbers a build conversation's [row], as its write left it, for the sync and sets its [clocks] to the time of that
     * write. The write stands, whatever becomes of it. A number taken late comes after later writes: a clock one of
     * them set stays.
     */
    private suspend fun stampBuildRow(customerId: String, conversationId: String, row: Map<String, AttributeValue>, vararg clocks: String) {
        val sequence = syncSequence ?: return
        val set = Clocks(Instant.now().toString(), clocks.associateWith { row[it]?.s() })
        sequence.numberStored("conversation") {
            val stamped = sequence.allocate(customerId) { seq -> listOf(stampUpdate(customerId, conversationId, seq, set).asItem()) }
            if (stamped == null && clocks.isNotEmpty()) sequence.allocate(customerId) { seq -> listOf(stampUpdate(customerId, conversationId, seq).asItem()) }
        }
    }

    /** The clocks a write sets to [now], and where each [stood] before it. */
    private class Clocks(val now: String, val stood: Map<String, String?>)

    /** Numbers the row and sets [clocks], unless one of them was set to a later time since. */
    private fun stampUpdate(customerId: String, conversationId: String, seq: Long, clocks: Clocks? = null): Update {
        val names = mutableMapOf("#cid" to CONVERSATION_ID_KEY, "#ss" to SYNC_SEQ_KEY)
        val values = mutableMapOf(":seq" to n(seq))
        val sets = mutableListOf("#ss = :seq")
        val conditions = mutableListOf("attribute_exists(#cid)")
        clocks?.stood?.entries?.forEachIndexed { i, (clock, stood) ->
            names["#c$i"] = clock
            values[":now"] = s(clocks.now)
            sets += "#c$i = :now"
            stood?.let { values[":c$i"] = s(it) }
            conditions += "(attribute_not_exists(#c$i) OR #c$i < :now${if (stood != null) " OR #c$i = :c$i" else ""})"
        }
        return Update.builder()
            .tableName(CONVERSATION_TABLE)
            .key(conversationKey(customerId, conversationId))
            .updateExpression("SET ${sets.joinToString(", ")}")
            .conditionExpression(conditions.joinToString(" AND "))
            .expressionAttributeNames(names)
            .expressionAttributeValues(values)
            .build()
    }

    /**
     * Writes a Mac's conversation row: created when the server has none; else its title, project,
     * read mark and agent replace the server's when [row]'s updatedAt is later than the row's sync
     * clock. False when the server's stood: the same or a later clock, a deleted conversation, or
     * a row of the other space. A build row's activity time (updatedAt) is set at birth only;
     * messages move it. A chat row's moves to now on every write the push makes, so the pull's
     * time feed carries the change to the account's other devices; a chat row has no agent.
     */
    suspend fun upsertSyncedConversation(customerId: String, row: SyncedConversation): Boolean {
        val names = mutableMapOf(
            "#cid" to CONVERSATION_ID_KEY, "#sp" to SPACE_KEY, "#aa" to ARCHIVED_AT_KEY, "#su" to SYNC_UPDATED_AT_KEY,
            "#cl" to "client", "#ca" to "createdAt", "#ua" to "updatedAt", "#t" to "title", "#pid" to PROJECT_ID_KEY,
        )
        val values = mutableMapOf(":build" to s(Space.BUILD.wire), ":u" to s(row.updatedAt), ":cl" to s(row.client), ":ca" to s(row.createdAt))
        val sets = mutableListOf("#su = :u", "#cl = if_not_exists(#cl, :cl)", "#ca = if_not_exists(#ca, :ca)")
        val removes = mutableListOf<String>()
        if (row.title != null) { values[":t"] = s(row.title); sets += "#t = :t" } else removes += "#t"
        if (row.projectId != null) { values[":pid"] = s(row.projectId); sets += "#pid = :pid" } else removes += "#pid"
        row.lastReadAt?.let { names["#rd"] = LAST_READ_AT_KEY; values[":rd"] = s(it); sets += "#rd = :rd" }
        row.lastReplyAt?.let { names["#lr"] = LAST_REPLY_AT_KEY; values[":lr"] = s(it); sets += "#lr = :lr" }
        val condition: String
        if (row.space == Space.BUILD) {
            names["#b"] = BUILD_CUSTOMER_ID_KEY
            values[":cid"] = s(customerId)
            sets += listOf("#sp = :build", "#b = :cid", "#ua = if_not_exists(#ua, :u)")
            row.agentId?.let { names["#ag"] = CONVERSATION_AGENT_ID_KEY; values[":ag"] = s(it); sets += "#ag = :ag" }
            condition = "attribute_not_exists(#cid) OR (#sp = :build AND attribute_not_exists(#aa) AND (attribute_not_exists(#su) OR #su < :u))"
        } else {
            values[":now"] = s(Instant.now().toString())
            sets += "#ua = :now"
            condition = "attribute_not_exists(#cid) OR ($CHAT_ROW AND attribute_not_exists(#aa) AND (attribute_not_exists(#su) OR #su < :u))"
        }
        val expression = "SET ${sets.joinToString(", ")}" + if (removes.isEmpty()) "" else " REMOVE ${removes.joinToString(", ")}"
        val update = Update.builder()
            .tableName(CONVERSATION_TABLE)
            .key(conversationKey(customerId, row.conversationId))
            .updateExpression(expression)
            .conditionExpression(condition)
            .expressionAttributeNames(names)
            .expressionAttributeValues(values)
            .build()
        if (row.space == Space.BUILD) return requireSync().allocate(customerId) { seq -> listOf(update.numbered(seq).asItem()) } != null
        return updateChatRow(update)
    }

    /**
     * Pins ([pinnedAt]) or unpins (null) a conversation of [space] as a Mac did at [updatedAt],
     * when that is later than the pin's sync clock. False when the server's pin stood or there is
     * no such live conversation in that space. A chat row's activity moves to now, as a pin on
     * the web moves it.
     */
    suspend fun setSyncedPin(customerId: String, conversationId: String, pinnedAt: String?, updatedAt: String, space: Space = Space.BUILD): Boolean {
        val names = mutableMapOf("#cid" to CONVERSATION_ID_KEY, "#sp" to SPACE_KEY, "#aa" to ARCHIVED_AT_KEY, "#pa" to PINNED_AT_KEY, "#pu" to PIN_UPDATED_AT_KEY)
        val values = mutableMapOf(":build" to s(Space.BUILD.wire), ":u" to s(updatedAt))
        val sets = mutableListOf("#pu = :u")
        if (pinnedAt != null) { values[":pa"] = s(pinnedAt); sets += "#pa = :pa" }
        if (space == Space.CHAT) { names["#ua"] = "updatedAt"; values[":now"] = s(Instant.now().toString()); sets += "#ua = :now" }
        val expression = "SET ${sets.joinToString(", ")}" + if (pinnedAt == null) " REMOVE #pa" else ""
        val inSpace = if (space == Space.BUILD) "#sp = :build" else CHAT_ROW
        val update = Update.builder()
            .tableName(CONVERSATION_TABLE)
            .key(conversationKey(customerId, conversationId))
            .updateExpression(expression)
            .conditionExpression("attribute_exists(#cid) AND $inSpace AND attribute_not_exists(#aa) AND (attribute_not_exists(#pu) OR #pu < :u)")
            .expressionAttributeNames(names)
            .expressionAttributeValues(values)
            .build()
        if (space == Space.BUILD) return requireSync().allocate(customerId) { seq -> listOf(update.numbered(seq).asItem()) } != null
        return updateChatRow(update)
    }

    /** [update] with the sync number [seq] set on the row it writes. */
    private fun Update.numbered(seq: Long): Update = toBuilder()
        .updateExpression(updateExpression().replaceFirst("SET ", "SET #ss = :seq, "))
        .expressionAttributeNames(expressionAttributeNames() + ("#ss" to SYNC_SEQ_KEY))
        .expressionAttributeValues(expressionAttributeValues() + (":seq" to n(seq)))
        .build()

    /** Runs [update] on its own; false when its condition failed. */
    private suspend fun updateChatRow(update: Update): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder().tableName(update.tableName()).key(update.key()).updateExpression(update.updateExpression())
                    .conditionExpression(update.conditionExpression()).expressionAttributeNames(update.expressionAttributeNames())
                    .expressionAttributeValues(update.expressionAttributeValues()).build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /**
     * Leaves a build conversation's row as its tombstone: archived at [deletedAt], numbered for
     * the sync, with its title, pin, project, vendors, runs, read marks and agent gone. The
     * messages go with the content deletion. False when there is no live build row by that id.
     */
    suspend fun tombstoneBuildConversation(customerId: String, conversationId: String, deletedAt: String): Boolean {
        fun update(seq: Long?): Update {
            val values = mutableMapOf(":build" to s(Space.BUILD.wire), ":d" to s(deletedAt))
            val sets = mutableListOf("#aa = :d", "#su = :d")
            seq?.let { values[":seq"] = n(it); sets += "#ss = :seq" }
            return Update.builder()
                .tableName(CONVERSATION_TABLE)
                .key(conversationKey(customerId, conversationId))
                .updateExpression("SET ${sets.joinToString(", ")} REMOVE #t, #pa, #pid, #v, #pr, #rm, #lr, #rd, #ag")
                .conditionExpression("attribute_exists(#cid) AND #sp = :build AND attribute_not_exists(#aa)")
                .expressionAttributeNames(mapOf(
                    "#cid" to CONVERSATION_ID_KEY, "#sp" to SPACE_KEY, "#aa" to ARCHIVED_AT_KEY, "#su" to SYNC_UPDATED_AT_KEY,
                    "#ss" to SYNC_SEQ_KEY, "#t" to "title", "#pa" to PINNED_AT_KEY, "#pid" to PROJECT_ID_KEY, "#v" to VENDORS_KEY,
                    "#pr" to PENDING_RUNS_KEY, "#rm" to RECENT_MESSAGES_KEY, "#lr" to LAST_REPLY_AT_KEY, "#rd" to LAST_READ_AT_KEY,
                    "#ag" to CONVERSATION_AGENT_ID_KEY,
                ))
                .expressionAttributeValues(values)
                .build()
        }
        val sequence = syncSequence
        if (sequence != null) return sequence.allocate(customerId) { seq -> listOf(update(seq).asItem()) } != null
        return withContext(Dispatchers.IO) {
            try {
                val u = update(null)
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder().tableName(CONVERSATION_TABLE).key(u.key()).updateExpression(u.updateExpression())
                        .conditionExpression(u.conditionExpression()).expressionAttributeNames(u.expressionAttributeNames())
                        .expressionAttributeValues(u.expressionAttributeValues()).build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }
    }

    /**
     * Inserts a Mac's message, keeping its createdAt (its updatedAt is now, when the server got
     * it), into a live conversation of [space], whose activity moves to now and whose vendors
     * learn the message's; a build message takes the next sync number with its conversation, and
     * a chat conversation's reply time moves to an assistant message's createdAt, as the engine
     * moves it when a reply lands. False when the message is already there, or its conversation
     * isn't a live one of [space].
     */
    suspend fun insertSyncedMessage(customerId: String, message: Message, space: Space = Space.BUILD): Boolean {
        val vendors = message.aiConfig.map { it.aiVendor.name }.toSet()
        val names = mutableMapOf("#cid" to CONVERSATION_ID_KEY, "#sp" to SPACE_KEY, "#aa" to ARCHIVED_AT_KEY, "#ua" to "updatedAt")
        val values = mutableMapOf(":build" to s(Space.BUILD.wire), ":now" to s(Instant.now().toString()))
        val sets = mutableListOf("#ua = :now")
        if (space == Space.CHAT && message.role == "assistant" && message.createdAt != null) {
            names["#lr"] = LAST_REPLY_AT_KEY; values[":lr"] = s(message.createdAt); sets += "#lr = :lr"
        }
        names["#rm"] = RECENT_MESSAGES_KEY
        values[":saved"] = AttributeValue.fromSs(listOf(RecentMessage(System.currentTimeMillis(), message.messageId).encode()))
        var expression = "SET ${sets.joinToString(", ")} ADD #rm :saved"
        if (vendors.isNotEmpty()) {
            names["#v"] = VENDORS_KEY
            values[":vendors"] = AttributeValue.builder().ss(vendors).build()
            expression += ", #v :vendors"
        }
        val inSpace = if (space == Space.BUILD) "#sp = :build" else CHAT_ROW
        fun items(seq: Long?) = listOf(
            Put.builder()
                .tableName(MESSAGE_TABLE)
                .item(messageItem(message.copy(syncSeq = seq), preserveCreatedAt = true))
                .conditionExpression("attribute_not_exists(#mid)")
                .expressionAttributeNames(mapOf("#mid" to MESSAGE_ID_SORT_KEY))
                .build()
                .let { TransactWriteItem.builder().put(it).build() },
            Update.builder()
                .tableName(CONVERSATION_TABLE)
                .key(conversationKey(customerId, message.conversationId))
                .updateExpression(expression)
                .conditionExpression("attribute_exists(#cid) AND $inSpace AND attribute_not_exists(#aa)")
                .expressionAttributeNames(names)
                .expressionAttributeValues(values)
                .build()
                .let { if (seq == null) it else it.numbered(seq) }
                .asItem(),
        )
        val inserted = if (space == Space.BUILD) requireSync().allocate(customerId) { seq -> items(seq) } != null
        else withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.transactWriteItems(TransactWriteItemsRequest.builder().transactItems(items(null)).build())
                true
            } catch (e: TransactionCanceledException) {
                if (e.cancellationReasons().any { it.code() == "ConditionalCheckFailed" }) false else throw e
            }
        }
        // A transaction doesn't answer the row it wrote. A push numbers a chat's messages in a row, so this looks every so often.
        if (inserted && (message.sequence ?: 0) % RecentMessage.KEPT == 0) {
            val row = getConversationRow(customerId, message.conversationId)
            withContext(Dispatchers.IO) { dropOldRecentMessages(customerId, message.conversationId, row?.get(RECENT_MESSAGES_KEY)?.ss().orEmpty()) }
        }
        return inserted
    }

    /**
     * Numbers messages the server wrote into a build conversation (a reply, a fork's copies) and the
     * conversation with them, so the Mac's next pull carries them. Nothing for a chat conversation.
     * The messages stand, whatever becomes of it.
     */
    suspend fun recordBuildMessages(customerId: String, conversationId: String, messageIds: List<String>) {
        val sequence = syncSequence ?: return
        if (messageIds.isEmpty()) return
        sequence.numberStored("message") {
            val row = withContext(Dispatchers.IO) {
                dynamoDbClient.getItem(
                    GetItemRequest.builder().tableName(CONVERSATION_TABLE).key(conversationKey(customerId, conversationId))
                        .projectionExpression("#sp").expressionAttributeNames(mapOf("#sp" to SPACE_KEY)).consistentRead(true).build()
                ).item()
            }
            if (row.isNullOrEmpty() || spaceOf(row) != Space.BUILD) return@numberStored
            suspend fun number(chunk: List<String>): Unit = try {
                sequence.allocate(customerId) { seq ->
                    chunk.map { messageId ->
                        Update.builder()
                            .tableName(MESSAGE_TABLE)
                            .key(mapOf(CONVERSATION_ID_KEY to s(conversationId), MESSAGE_ID_SORT_KEY to s(messageId)))
                            .updateExpression("SET #ss = :seq")
                            .conditionExpression("attribute_exists(#mid)")
                            .expressionAttributeNames(mapOf("#ss" to SYNC_SEQ_KEY, "#mid" to MESSAGE_ID_SORT_KEY))
                            .expressionAttributeValues(mapOf(":seq" to n(seq)))
                            .build()
                            .asItem()
                    } + stampUpdate(customerId, conversationId, seq).asItem()
                }
                Unit
            } catch (e: DynamoDbException) {
                // A transaction has a limit in bytes too, which counts the messages it only stamps.
                if (chunk.size == 1 || !e.isRefusedAsInvalid()) throw e
                chunk.chunked((chunk.size + 1) / 2).forEach { number(it) }
            }
            messageIds.chunked(BuildSyncSequenceRepository.MAX_ITEMS - 1).forEach { number(it) }
        }
    }

    /** One conversation's whole row, read consistently; null when the customer has none by that id. */
    suspend fun getConversationRow(customerId: String, conversationId: String): Map<String, AttributeValue>? = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(CONVERSATION_TABLE).key(conversationKey(customerId, conversationId)).consistentRead(true).build()
        ).item()?.takeIf { it.isNotEmpty() }
    }

    /**
     * The customer's build rows numbered after [since] and, unless it is null, up to [upper], lowest
     * number first, at most [limit]: the sync index's page with those of [recent] ([SyncPosition])
     * that it doesn't show, each row then read whole from the table.
     */
    suspend fun listBuildRowsBySequence(
        customerId: String, since: Long, upper: Long?, limit: Int, recent: Map<String, Long> = emptyMap(),
    ): BuildRowsPage = withContext(Dispatchers.IO) {
        if (upper != null && upper <= since) return@withContext BuildRowsPage(emptyList(), null)
        val response = dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(CONVERSATION_TABLE)
                .indexName(CONVERSATION_SYNC_GSI_KEY)
                .keyConditionExpression("#b = :cid AND " + if (upper == null) "#ss >= :from" else "#ss BETWEEN :from AND :to")
                .expressionAttributeNames(mapOf("#b" to BUILD_CUSTOMER_ID_KEY, "#ss" to SYNC_SEQ_KEY))
                .expressionAttributeValues(mapOf(":cid" to s(customerId), ":from" to n(since + 1)) + listOfNotNull(upper?.let { ":to" to n(it) }))
                .scanIndexForward(true)
                .limit(limit)
                .build()
        )
        // The next page goes on from the last number: the key only says that there is one.
        val listed = response.items().associate { it.getValue(CONVERSATION_ID_KEY).s() to it.getValue(SYNC_SEQ_KEY).n().toLong() }
        val all = (listed + recent.filter { (id, seq) -> id !in listed && seq > since && seq <= (upper ?: seq) }).entries.sortedBy { it.value }
        val page = all.take(limit)
        BuildRowsPage(
            wholeRows(customerId, page.map { mapOf(CONVERSATION_ID_KEY to s(it.key)) }),
            response.nextKey() ?: page.lastOrNull()?.takeIf { page.size < all.size }?.let { conversationKey(customerId, it.key) },
            numbers = page.associate { it.key to it.value },
        )
    }

    /**
     * Every build row of the customer, newest activity first, a page at a time from
     * [CONVERSATION_BUILD_UPDATED_GSI_KEY]: a Mac's first pull reads the whole history this way.
     */
    suspend fun listBuildRowsByActivity(customerId: String, startKey: Map<String, AttributeValue>?, limit: Int): BuildRowsPage = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(CONVERSATION_TABLE)
                .indexName(CONVERSATION_BUILD_UPDATED_GSI_KEY)
                .keyConditionExpression("#b = :cid")
                .expressionAttributeNames(mapOf("#b" to BUILD_CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":cid" to s(customerId)))
                .scanIndexForward(false)
                .limit(limit)
                .apply { startKey?.let { exclusiveStartKey(it) } }
                .build()
        )
        val rows = wholeRows(customerId, response.items())
        BuildRowsPage(rows, response.nextKey(), listingKeys(rows, response.items(), BUILD_CUSTOMER_ID_KEY))
    }

    /**
     * The customer's chat rows from [CONVERSATION_CUSTOMER_UPDATED_GSI_KEY], a page at a time: the
     * whole history newest first when [since] is null, else those with updatedAt at or after
     * [since] oldest first. The index holds the build rows too (its projection carries no space),
     * so they are dropped after the read and the index is read on, up to
     * [MAX_LISTING_QUERIES_PER_PAGE] times, until the page is full or the rows run out; a page may
     * still come back short with a key to continue from.
     */
    suspend fun listChatRowsByActivity(customerId: String, startKey: Map<String, AttributeValue>?, limit: Int, since: String?): BuildRowsPage = withContext(Dispatchers.IO) {
        val rows = mutableListOf<Map<String, AttributeValue>>()
        val keys = mutableListOf<Map<String, AttributeValue>>()
        var key = startKey
        var queries = 0
        do {
            val response = dynamoDbClient.query(
                QueryRequest.builder()
                    .tableName(CONVERSATION_TABLE)
                    .indexName(CONVERSATION_CUSTOMER_UPDATED_GSI_KEY)
                    .keyConditionExpression(if (since == null) "#cid = :cid" else "#cid = :cid AND #ua >= :since")
                    .expressionAttributeNames(buildMap { put("#cid", CUSTOMER_ID_KEY); if (since != null) put("#ua", "updatedAt") })
                    .expressionAttributeValues(buildMap { put(":cid", s(customerId)); since?.let { put(":since", s(it)) } })
                    .scanIndexForward(since != null)
                    .limit(limit - rows.size)
                    .apply { key?.let { exclusiveStartKey(it) } }
                    .build()
            )
            val chats = wholeRows(customerId, response.items()).filter { spaceOf(it) == Space.CHAT }
            rows += chats
            keys += listingKeys(chats, response.items())
            key = response.nextKey()
            queries++
        } while (rows.size < limit && key != null && queries < MAX_LISTING_QUERIES_PER_PAGE)
        BuildRowsPage(rows, key, keys)
    }

    /**
     * Where each of [rows] stands in the index [items] came from, as an exclusive start key: the
     * item's own key attributes, since the row's activity may have moved on in the meantime.
     */
    private fun listingKeys(
        rows: List<Map<String, AttributeValue>>, items: List<Map<String, AttributeValue>>, partition: String = CUSTOMER_ID_KEY,
    ): List<Map<String, AttributeValue>> {
        val names = setOf(partition, "updatedAt", CUSTOMER_ID_KEY, CONVERSATION_ID_KEY)
        val byId = items.associateBy { it[CONVERSATION_ID_KEY]?.s() }
        return rows.map { row -> byId.getValue(row[CONVERSATION_ID_KEY]?.s()).filterKeys { it in names } }
    }

    /** The table's rows behind index [items], in the index's order; a row gone since is left out. */
    private suspend fun wholeRows(customerId: String, items: List<Map<String, AttributeValue>>): List<Map<String, AttributeValue>> {
        val ids = items.mapNotNull { it[CONVERSATION_ID_KEY]?.s() }
        if (ids.isEmpty()) return emptyList()
        val byId = dynamoDbClient.batchGetWithRetry(
            tableName = CONVERSATION_TABLE,
            keys = ids.map { conversationKey(customerId, it) },
            consistentRead = true,
        ).associateBy { it[CONVERSATION_ID_KEY]?.s() }
        return ids.mapNotNull { byId[it] }
    }

    private fun conversationKey(customerId: String, conversationId: String) =
        mapOf(CUSTOMER_ID_KEY to s(customerId), CONVERSATION_ID_KEY to s(conversationId))

    private companion object {
        const val MAX_BATCH_GET = 100
        const val MAX_BATCH_WRITE = 25
        val COPY_PAUSE = 25.milliseconds
        const val COPY_ATTEMPTS = 12
        /** What a build conversation's copy still gets once it is stored: its number in the sync. */
        const val COPY_NUMBER_BYTES = 32L
        /** Longer than any write takes from its time to the table and to every replica of it. */
        val FIRST_MESSAGE_SETTLED: Duration = Duration.ofMinutes(1)
        val LISTED_WITHIN = 3.seconds
        /** What one read capacity unit reads eventually consistent: two items of 4 KB. A consistent read gets half. */
        const val EVENTUAL_READ_UNIT_BYTES = 8 * 1024
        /** A condition's clause for a row of the chat space: no space, or not the build one. */
        const val CHAT_ROW = "(attribute_not_exists(#sp) OR #sp <> :build)"

        val MESSAGE_ATTRIBUTES = listOf(
            "messageId", "conversationId", "sequence", "client", "role", "customerId", "text", "aiConfig", "previousMessageId", "attachments",
            "createdAt", "activityJson", "webSourcesJson",
        )
        /** What a thread replays and folds; `itemToMessage` needs the rest of [MESSAGE_ATTRIBUTES]. */
        val THREAD_ATTRIBUTES = MESSAGE_ATTRIBUTES + listOf("toolCallsJson", "toolResultsJson", CONTEXT_SNAPSHOT_FLAG, FORKED_FROM_MESSAGE_ID)
        /** What `ConversationService.getConversationHistory` answers. */
        val OPENED_ATTRIBUTES = MESSAGE_ATTRIBUTES + listOf(
            "instructionId", "instructionVersion", "learnedFactsJson", "errorJson", "stopReason", "inputTokens", "outputTokens", "totalTokens",
            "tokensReadFromCache", "reasoningTokens", "costUsd", "reasoningCostUsd", "usageByModelJson",
        )
        /** What [getMessagesToLearn] answers. */
        val LEARNED_ATTRIBUTES = listOf(
            "messageId", "conversationId", "sequence", "client", "role", "customerId", "text", "aiConfig", "previousMessageId", "learnedFactsJson", "createdAt",
        )
        /** For a read that leaves the system prompt out, which a message can't be without. */
        val NO_SYSTEM_PROMPT = "systemPrompt" to AttributeValue.fromS("")
    }

    /** What DynamoDB counts a row as: its attributes' names and values, strings in UTF-8. */
    private fun Map<String, AttributeValue>.storedBytes(): Long {
        fun size(value: AttributeValue): Long = when {
            value.s() != null -> value.s().toByteArray(Charsets.UTF_8).size.toLong()
            value.hasM() -> 3 + value.m().entries.sumOf { (name, v) -> name.length + 1 + size(v) }
            value.hasL() -> 3 + value.l().sumOf { 1 + size(it) }
            value.hasSs() -> value.ss().sumOf { it.length.toLong() }
            value.n() != null -> value.n().length.toLong() / 2 + 2
            else -> 1L
        }
        return entries.sumOf { (name, value) -> name.length + size(value) }
    }

    private fun Update.asItem(): TransactWriteItem = TransactWriteItem.builder().update(this).build()
    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()
    private fun n(value: Long): AttributeValue = AttributeValue.builder().n(value.toString()).build()

    private fun attachmentsToAttributeValue(
        attachments: List<com.genflowly.models.AttachmentRef>
    ): AttributeValue =
        AttributeValue.builder()
            .l(
                attachments.map { attachment ->
                    AttributeValue.builder()
                        .m(
                            buildMap {
                                put("attachmentId", AttributeValue.builder().s(attachment.attachmentId).build())
                                put("s3Key", AttributeValue.builder().s(attachment.s3Key).build())
                                put("mediaType", AttributeValue.builder().s(attachment.mediaType).build())
                                // Persist the display name when set (uploaded PDFs, generated
                                // artifacts) so a reloaded conversation names the document;
                                // rows written before this read back with a null filename.
                                attachment.filename?.let {
                                    put("filename", AttributeValue.builder().s(it).build())
                                }
                            }
                        )
                        .build()
                }
            )
            .build()

    private fun attributeValueToAttachments(
        attributeValue: AttributeValue?
    ): List<com.genflowly.models.AttachmentRef> =
        attributeValue?.l()?.mapNotNull { av ->
            val map = av.m()
            val attachmentId = map["attachmentId"]?.s() ?: return@mapNotNull null
            val s3Key = map["s3Key"]?.s() ?: return@mapNotNull null
            val mediaType = map["mediaType"]?.s() ?: return@mapNotNull null
            com.genflowly.models.AttachmentRef(
                attachmentId = attachmentId,
                s3Key = s3Key,
                mediaType = mediaType,
                filename = map["filename"]?.s()
            )
        } ?: emptyList()
}
