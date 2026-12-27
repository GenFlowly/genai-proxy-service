package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.MEMORY_ID_KEY
import com.genflowly.DynamoDBConstants.MEMORY_ITEM_PREFIX
import com.genflowly.DynamoDBConstants.MEMORY_OP_PREFIX
import com.genflowly.DynamoDBConstants.SYNC_SEQ_KEY
import com.genflowly.models.api.CustomerMemory
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import com.genflowly.models.api.effectivePlacements
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem

/** What an operation did to its memory. */
@Serializable
enum class MemoryOpKind { CREATE, SET_TEXT, SET_PLACEMENTS, DELETE }

/**
 * One change to a memory as the sync feed carries it, the shape the Mac's own log keeps:
 * [id] is `MEMOP#<13-digit ms>#<uuid>`, [target] the memory, [version] the memory's version
 * after it, [type] why it happened, and the rest what it set and where it was learned.
 */
@Serializable
data class MemoryOp(
    val id: String,
    val op: MemoryOpKind,
    val target: String,
    val version: Int,
    val type: MemoryChangeType,
    val createdAt: String,
    val text: String? = null,
    val placements: List<MemoryPlacement>? = null,
    val kind: MemoryKind? = null,
    val category: String? = null,
    val previousText: String? = null,
    val from: List<MemoryPlacement>? = null,
    val to: List<MemoryPlacement>? = null,
    val sourceType: MemorySourceType? = null,
    val conversationId: String? = null,
    val messageId: String? = null,
    val noteKey: String? = null,
    val reason: String? = null,
    val runId: String? = null,
) {
    fun cause() = MemoryChangeCause(type, sourceType, conversationId, messageId, noteKey, reason, runId)

    fun toJson(): JsonObject = json.encodeToJsonElement(serializer(), this) as JsonObject

    companion object {
        val json = Json { ignoreUnknownKeys = true; encodeDefaults = false }

        /** An operation on [memory] made by [cause] at [at], with [id] (a fresh one when null). */
        fun of(
            id: String?,
            op: MemoryOpKind,
            memory: CustomerMemory,
            cause: MemoryChangeCause,
            at: String,
            previousText: String? = null,
            from: List<MemoryPlacement>? = null,
            to: List<MemoryPlacement>? = null,
        ) = MemoryOp(
            id = id ?: newId(Instant.parse(at)),
            op = op,
            target = memory.memoryId,
            version = memory.version,
            type = cause.type,
            createdAt = at,
            text = memory.text.takeIf { op != MemoryOpKind.DELETE },
            placements = memory.effectivePlacements().takeIf { op != MemoryOpKind.DELETE },
            kind = memory.kind.takeIf { op != MemoryOpKind.DELETE },
            category = memory.category.takeIf { op != MemoryOpKind.DELETE },
            previousText = previousText,
            from = from,
            to = to,
            sourceType = cause.sourceType,
            conversationId = cause.conversationId,
            messageId = cause.messageId,
            noteKey = cause.noteKey,
            reason = cause.reason?.takeIf { it.isNotBlank() },
            runId = cause.runId,
        )

        /** A memory as it stands, as the CREATE a Mac rebuilds it from: the same id for the same state. */
        fun snapshot(memory: CustomerMemory): MemoryOp {
            val at = memory.updatedAt.ifBlank { memory.createdAt }.ifBlank { Instant.EPOCH.toString() }
            val type = if (memory.sourceType == MemorySourceType.USER) MemoryChangeType.ADDED_BY_YOU else MemoryChangeType.LEARNED
            return of(
                id = "$MEMORY_OP_PREFIX${millis(Instant.parse(at))}#${memory.memoryId.removePrefix(MEMORY_ITEM_PREFIX)}",
                op = MemoryOpKind.CREATE, memory = memory, cause = MemoryChangeCause(type, memory.sourceType), at = at,
            )
        }

        fun newId(at: Instant): String = "$MEMORY_OP_PREFIX${millis(at)}#${UUID.randomUUID()}"

        private fun millis(at: Instant) = "%013d".format(at.toEpochMilli().coerceAtLeast(0))

        val ID: Regex = Regex("$MEMORY_OP_PREFIX[0-9]{13}#[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
        val TARGET: Regex = Regex("$MEMORY_ITEM_PREFIX[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
    }
}

/**
 * The memory sync's operation log in CustomerMemory, one `MEMOP#…` row per operation under
 * the memory's customer. An operation that changed the server's copy is written in the same
 * transaction as the change and numbered on the account's sync sequence
 * ([BuildSyncSequenceRepository]), so a pull after a cursor answers exactly the operations
 * since; one that changed nothing (a Mac's operation a later change had already beaten) is
 * written without a number, as the proof it was taken, and never pulled.
 */
class MemoryOpLog(
    private val dynamoDbClient: DynamoDbClient,
    private val sequence: BuildSyncSequenceRepository,
    private val logger: KLogger,
) {

    /** Writes [items] and [op], numbered, in one transaction; false when one of [items]' conditions failed. */
    suspend fun record(customerId: String, op: MemoryOp, items: List<TransactWriteItem>): Boolean =
        sequence.allocate(customerId) { seq -> items + put(customerId, op, seq) } != null

    /** Records [op] alone, numbered, after a change made elsewhere; a failure is logged, the change stands. */
    suspend fun recordAlone(customerId: String, op: MemoryOp) {
        try {
            record(customerId, op, emptyList())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Memory sync: couldn't log ${op.op} of ${op.target} for $customerId; a Mac learns it on its next history pull" }
        }
    }

    /** Records [op] as taken without a number: it changed nothing, so no Mac needs it. */
    suspend fun recordNoop(customerId: String, op: MemoryOp): Unit = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(CUSTOMER_MEMORY_TABLE)
                    .item(item(customerId, op, null))
                    .conditionExpression("attribute_not_exists($MEMORY_ID_KEY)")
                    .build()
            )
        } catch (_: ConditionalCheckFailedException) {
        }
    }

    /** Whether the operation [opId] was taken already. */
    suspend fun applied(customerId: String, opId: String): Boolean = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_MEMORY_TABLE)
                .key(key(customerId, opId))
                .projectionExpression(MEMORY_ID_KEY)
                .consistentRead(true)
                .build()
        ).hasItem()
    }

    /** The operations numbered in ([since], [upper]] for [customerId], the lowest first ([LowestNumbered]). */
    suspend fun changes(customerId: String, since: Long, upper: Long): NumberedRows<MemoryOp> {
        val lowest = LowestNumbered<MemoryOp>(since, upper)
        dynamoDbClient.queryPages(
            QueryRequest.builder()
                .tableName(CUSTOMER_MEMORY_TABLE)
                .keyConditionExpression("$CUSTOMER_ID_KEY = :cid AND begins_with($MEMORY_ID_KEY, :prefix)")
                .filterExpression("#seq > :since AND #seq <= :upper")
                .expressionAttributeNames(mapOf("#seq" to SYNC_SEQ_KEY))
                .expressionAttributeValues(
                    mapOf(":cid" to s(customerId), ":prefix" to s(MEMORY_OP_PREFIX), ":since" to n(since), ":upper" to n(upper))
                )
                .consistentRead(true)
                .build()
        ).collect { page ->
            page.items().forEach { item ->
                val seq = item[SYNC_SEQ_KEY]?.n()?.toLongOrNull() ?: return@forEach
                val op = item[OP_JSON]?.s()?.let { runCatching { MemoryOp.json.decodeFromString(MemoryOp.serializer(), it) }.getOrNull() } ?: return@forEach
                lowest.add(seq, op)
            }
        }
        return lowest.rows()
    }

    private fun put(customerId: String, op: MemoryOp, seq: Long): TransactWriteItem = TransactWriteItem.builder().put(
        Put.builder()
            .tableName(CUSTOMER_MEMORY_TABLE)
            .item(item(customerId, op, seq))
            .conditionExpression("attribute_not_exists($MEMORY_ID_KEY)")
            .build()
    ).build()

    private fun item(customerId: String, op: MemoryOp, seq: Long?): Map<String, AttributeValue> = buildMap {
        put(CUSTOMER_ID_KEY, s(customerId))
        put(MEMORY_ID_KEY, s(op.id))
        put(TARGET, s(op.target))
        put(CREATED_AT, s(op.createdAt))
        put(OP_JSON, s(MemoryOp.json.encodeToString(MemoryOp.serializer(), op)))
        seq?.let { put(SYNC_SEQ_KEY, n(it)) }
    }

    private fun key(customerId: String, opId: String) = mapOf(CUSTOMER_ID_KEY to s(customerId), MEMORY_ID_KEY to s(opId))
    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Long) = AttributeValue.builder().n(value.toString()).build()

    private companion object {
        const val TARGET = "target"
        const val CREATED_AT = "createdAt"
        const val OP_JSON = "opJson"
    }
}
