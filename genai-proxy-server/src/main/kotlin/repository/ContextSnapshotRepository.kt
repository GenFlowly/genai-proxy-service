package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOT_ITEM_KEY
import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.service.SnapshotDoc
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/** The messages of one turn: the user message and the reply the branch continued from. */
@Serializable
data class TurnIds(val user: String, val reply: String)

/**
 * A context snapshot: the branch of [conversationId] up to and including
 * [replyId], folded into [doc]. [turns] maps every T-number it covers to its
 * messages, so a turn can be read back verbatim; [authors] are the customers
 * who wrote those turns.
 */
data class ContextSnapshot(
    val conversationId: String,
    val customerId: String,
    val replyId: String,
    val userMessageId: String,
    val turn: Int,
    /** The reply of the snapshot this one was folded from; null for a rebuild from the transcript. */
    val basedOn: String?,
    /** The first turn this snapshot's call read verbatim. */
    val foldsFromTurn: Int,
    val rebuiltAtTurn: Int,
    /** Folds since the last rebuild (0 for a rebuild). */
    val foldsSinceRebuild: Int,
    val turns: Map<Int, TurnIds>,
    val authors: Set<String>,
    val doc: SnapshotDoc,
    val tokensEstimate: Int,
    val vendor: String? = null,
    val model: String? = null,
    val updatedAt: String = Instant.now().toString(),
    val version: Int = SNAPSHOT_VERSION,
) {
    companion object {
        const val SNAPSHOT_VERSION = 1
    }
}

/** A fold waiting to run or to be retried. */
data class PendingSnapshot(
    val conversationId: String,
    val customerId: String,
    val replyId: String,
    val attempts: Int,
)

/**
 * The ContextSnapshots table: snapshot items and the durable queue of folds.
 * Its own table, so the Message partition a turn queries stays messages only.
 */
class ContextSnapshotRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
) {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = false }

    suspend fun get(conversationId: String, replyId: String): ContextSnapshot? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CONTEXT_SNAPSHOTS_TABLE)
                .key(key(conversationId, snapshotKey(replyId)))
                .build()
        ).item()
        if (item.isNullOrEmpty()) null else decode(item)
    }

    suspend fun put(snapshot: ContextSnapshot) = withContext(Dispatchers.IO) {
        dynamoDbClient.putItem(
            PutItemRequest.builder()
                .tableName(CONTEXT_SNAPSHOTS_TABLE)
                .item(encode(snapshot))
                .build()
        )
        Unit
    }

    suspend fun delete(conversationId: String, replyId: String) = withContext(Dispatchers.IO) {
        dynamoDbClient.deleteItem(
            DeleteItemRequest.builder()
                .tableName(CONTEXT_SNAPSHOTS_TABLE)
                .key(key(conversationId, snapshotKey(replyId)))
                .build()
        )
        Unit
    }

    /** Every snapshot of the conversation, on every branch. */
    suspend fun listForConversation(conversationId: String): List<ContextSnapshot> = withContext(Dispatchers.IO) {
        val snapshots = mutableListOf<ContextSnapshot>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val response = dynamoDbClient.query(
                QueryRequest.builder()
                    .tableName(CONTEXT_SNAPSHOTS_TABLE)
                    .keyConditionExpression("#cid = :cid AND begins_with(#key, :prefix)")
                    .expressionAttributeNames(mapOf("#cid" to CONVERSATION_ID_KEY, "#key" to CONTEXT_SNAPSHOT_ITEM_KEY))
                    .expressionAttributeValues(mapOf(
                        ":cid" to s(conversationId),
                        ":prefix" to s(DynamoDBConstants.CONTEXT_SNAPSHOT_PREFIX),
                    ))
                    .apply { startKey?.let { exclusiveStartKey(it) } }
                    .build()
            )
            response.items().mapNotNullTo(snapshots) { decode(it) }
            startKey = response.lastEvaluatedKey()?.takeIf { it.isNotEmpty() }
        } while (startKey != null)
        snapshots
    }

    /**
     * Queues the fold up to [replyId]. False when it is already queued: one
     * fold per reply, whichever vendor's stream of the turn asked first.
     */
    suspend fun claimPending(customerId: String, conversationId: String, replyId: String, dueAt: Instant): Boolean =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.putItem(
                    PutItemRequest.builder()
                        .tableName(CONTEXT_SNAPSHOTS_TABLE)
                        .item(
                            key(conversationId, pendingKey(replyId)) + mapOf(
                                CUSTOMER_ID_KEY to s(customerId),
                                REPLY_ID to s(replyId),
                                PENDING_SHARD to s(PENDING_SHARD_VALUE),
                                DUE_AT to s(dueAt.toString()),
                                ATTEMPTS to n(0),
                                UPDATED_AT to s(Instant.now().toString()),
                            )
                        )
                        .conditionExpression("attribute_not_exists(#key)")
                        .expressionAttributeNames(mapOf("#key" to CONTEXT_SNAPSHOT_ITEM_KEY))
                        .build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }

    /**
     * Counts an attempt and pushes the row's next run out by [retryDelaySeconds],
     * so a crash mid-attempt retries later instead of at once. The new count,
     * or null when the row is gone (the fold finished).
     */
    suspend fun startPendingAttempt(conversationId: String, replyId: String, retryDelaySeconds: Long): Int? =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(CONTEXT_SNAPSHOTS_TABLE)
                        .key(key(conversationId, pendingKey(replyId)))
                        .updateExpression("SET #attempts = if_not_exists(#attempts, :zero) + :one, #due = :due, #updated = :now")
                        .conditionExpression("attribute_exists(#key)")
                        .expressionAttributeNames(mapOf(
                            "#attempts" to ATTEMPTS, "#due" to DUE_AT, "#updated" to UPDATED_AT,
                            "#key" to CONTEXT_SNAPSHOT_ITEM_KEY,
                        ))
                        .expressionAttributeValues(mapOf(
                            ":zero" to n(0),
                            ":one" to n(1),
                            ":due" to s(Instant.now().plusSeconds(retryDelaySeconds).toString()),
                            ":now" to s(Instant.now().toString()),
                        ))
                        .returnValues(ReturnValue.UPDATED_NEW)
                        .build()
                ).attributes()?.get(ATTEMPTS)?.n()?.toIntOrNull()
            } catch (e: ConditionalCheckFailedException) {
                null
            }
        }

    suspend fun deletePending(conversationId: String, replyId: String) = withContext(Dispatchers.IO) {
        dynamoDbClient.deleteItem(
            DeleteItemRequest.builder()
                .tableName(CONTEXT_SNAPSHOTS_TABLE)
                .key(key(conversationId, pendingKey(replyId)))
                .build()
        )
        Unit
    }

    /** Queued folds due at or before [now], oldest first, across all conversations. */
    suspend fun duePending(now: Instant, limit: Int): List<PendingSnapshot> = withContext(Dispatchers.IO) {
        dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(CONTEXT_SNAPSHOTS_TABLE)
                .indexName(DynamoDBConstants.CONTEXT_SNAPSHOT_PENDING_INDEX)
                .keyConditionExpression("#shard = :shard AND #due <= :now")
                .expressionAttributeNames(mapOf("#shard" to PENDING_SHARD, "#due" to DUE_AT))
                .expressionAttributeValues(mapOf(":shard" to s(PENDING_SHARD_VALUE), ":now" to s(now.toString())))
                .limit(limit)
                .build()
        ).items().mapNotNull { item ->
            PendingSnapshot(
                conversationId = item[CONVERSATION_ID_KEY]?.s() ?: return@mapNotNull null,
                customerId = item[CUSTOMER_ID_KEY]?.s() ?: return@mapNotNull null,
                replyId = item[REPLY_ID]?.s() ?: return@mapNotNull null,
                attempts = item[ATTEMPTS]?.n()?.toIntOrNull() ?: 0,
            )
        }
    }

    internal fun encode(snapshot: ContextSnapshot): Map<String, AttributeValue> =
        key(snapshot.conversationId, snapshotKey(snapshot.replyId)) + buildMap {
            put(CUSTOMER_ID_KEY, s(snapshot.customerId))
            put(REPLY_ID, s(snapshot.replyId))
            put(USER_MESSAGE_ID, s(snapshot.userMessageId))
            put(TURN, n(snapshot.turn))
            snapshot.basedOn?.let { put(BASED_ON, s(it)) }
            put(FOLDS_FROM_TURN, n(snapshot.foldsFromTurn))
            put(REBUILT_AT_TURN, n(snapshot.rebuiltAtTurn))
            put(FOLDS_SINCE_REBUILD, n(snapshot.foldsSinceRebuild))
            put(TURNS_JSON, s(json.encodeToString(TURNS_SERIALIZER, snapshot.turns.mapKeys { it.key.toString() })))
            if (snapshot.authors.isNotEmpty()) put(AUTHORS, AttributeValue.builder().ss(snapshot.authors.sorted()).build())
            put(DOC_JSON, s(json.encodeToString(SnapshotDoc.serializer(), snapshot.doc)))
            put(TOKENS_ESTIMATE, n(snapshot.tokensEstimate))
            snapshot.vendor?.let { put(VENDOR, s(it)) }
            snapshot.model?.let { put(MODEL, s(it)) }
            put(UPDATED_AT, s(snapshot.updatedAt))
            put(VERSION, n(snapshot.version))
        }

    /** Null for an item that can't be read back whole: the branch falls back to an older snapshot. */
    internal fun decode(item: Map<String, AttributeValue>): ContextSnapshot? = try {
        ContextSnapshot(
            conversationId = item.getValue(CONVERSATION_ID_KEY).s(),
            customerId = item.getValue(CUSTOMER_ID_KEY).s(),
            replyId = item.getValue(REPLY_ID).s(),
            userMessageId = item[USER_MESSAGE_ID]?.s().orEmpty(),
            turn = item.getValue(TURN).n().toInt(),
            basedOn = item[BASED_ON]?.s(),
            foldsFromTurn = item[FOLDS_FROM_TURN]?.n()?.toIntOrNull() ?: 1,
            rebuiltAtTurn = item[REBUILT_AT_TURN]?.n()?.toIntOrNull() ?: 0,
            foldsSinceRebuild = item[FOLDS_SINCE_REBUILD]?.n()?.toIntOrNull() ?: 0,
            turns = json.decodeFromString(TURNS_SERIALIZER, item.getValue(TURNS_JSON).s())
                .mapKeys { it.key.toInt() },
            authors = item[AUTHORS]?.ss()?.toSet().orEmpty(),
            doc = json.decodeFromString(SnapshotDoc.serializer(), item.getValue(DOC_JSON).s()),
            tokensEstimate = item[TOKENS_ESTIMATE]?.n()?.toIntOrNull() ?: 0,
            vendor = item[VENDOR]?.s(),
            model = item[MODEL]?.s(),
            updatedAt = item[UPDATED_AT]?.s().orEmpty(),
            version = item[VERSION]?.n()?.toIntOrNull() ?: ContextSnapshot.SNAPSHOT_VERSION,
        )
    } catch (e: Exception) {
        logger.warn { "Unreadable context snapshot ${item[CONTEXT_SNAPSHOT_ITEM_KEY]?.s()} of ${item[CONVERSATION_ID_KEY]?.s()}: ${e.message}" }
        null
    }

    private fun key(conversationId: String, itemKey: String) =
        mapOf(CONVERSATION_ID_KEY to s(conversationId), CONTEXT_SNAPSHOT_ITEM_KEY to s(itemKey))

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Int) = AttributeValue.builder().n(value.toString()).build()

    companion object {
        fun snapshotKey(replyId: String) = "${DynamoDBConstants.CONTEXT_SNAPSHOT_PREFIX}$replyId"
        fun pendingKey(replyId: String) = "${DynamoDBConstants.CONTEXT_SNAPSHOT_PENDING_PREFIX}$replyId"

        private val TURNS_SERIALIZER = MapSerializer(String.serializer(), TurnIds.serializer())
        private const val REPLY_ID = "replyId"
        private const val USER_MESSAGE_ID = "userMessageId"
        private const val TURN = "turn"
        private const val BASED_ON = "basedOn"
        private const val FOLDS_FROM_TURN = "foldsFromTurn"
        private const val REBUILT_AT_TURN = "rebuiltAtTurn"
        private const val FOLDS_SINCE_REBUILD = "foldsSinceRebuild"
        private const val TURNS_JSON = "turnsJson"
        private const val AUTHORS = "authors"
        private const val DOC_JSON = "docJson"
        private const val TOKENS_ESTIMATE = "tokensEstimate"
        private const val VENDOR = "vendor"
        private const val MODEL = "model"
        private const val UPDATED_AT = "updatedAt"
        private const val VERSION = "version"
        private const val PENDING_SHARD = "pendingShard"
        private const val PENDING_SHARD_VALUE = "PENDING"
        private const val DUE_AT = "dueAt"
        private const val ATTEMPTS = "attempts"
    }
}
