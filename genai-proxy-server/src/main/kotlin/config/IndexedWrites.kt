package com.genflowly.config

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.models.EmbeddingVendor
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexEventType
import com.genflowly.models.IndexKind
import com.genflowly.observability.Metrics
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.PlatformVectorDbAssignmentRepository
import com.genflowly.repository.PurgeJobType
import java.time.Instant
import mu.KotlinLogging
import software.amazon.awssdk.awscore.AwsRequestOverrideConfiguration
import software.amazon.awssdk.awscore.exception.AwsServiceException
import software.amazon.awssdk.core.SdkRequest
import software.amazon.awssdk.core.SdkResponse
import software.amazon.awssdk.core.interceptor.Context
import software.amazon.awssdk.core.interceptor.ExecutionAttribute
import software.amazon.awssdk.core.interceptor.ExecutionAttributes
import software.amazon.awssdk.core.interceptor.ExecutionInterceptor
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemResponse
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse

private val logger = KotlinLogging.logger {}

/** What a write to an indexed table says of itself where its request doesn't show it. */
sealed interface IndexWrite {
    /** The rows are of [customerId]'s items: a message's row names its author, not its conversation's owner. */
    data class Of(val customerId: String) : IndexWrite

    /** Rows go, and a stored deletion job tells the index of it. */
    data object DeletedByJob : IndexWrite
}

private val INDEX_WRITE = ExecutionAttribute<IndexWrite>("GenflowlyIndexWrite")

fun AwsRequestOverrideConfiguration.Builder.indexed(write: IndexWrite): AwsRequestOverrideConfiguration.Builder = putExecutionAttribute(INDEX_WRITE, write)

/**
 * Sees every write of the database client, and hands [saved] what the index has to hear of: a saved exchange, memory,
 * instruction or part, and a key, model, vector database or yes to chat indexing that lets items get vectors. So a new way
 * to save something needs no call of its own. It reads nothing, waits for nothing, and whatever goes wrong here leaves the
 * write and its answer as they are.
 *
 * A write to an indexed table that tells neither its owner nor how the index hears of it is [undeclared]: the name of the
 * table. It is an error of the code's, so the tests' clients throw there.
 */
class IndexedWrites(
    private val saved: (IndexEvent) -> Unit,
    private val clock: () -> Instant = Instant::now,
    private val undeclared: (String) -> Unit = ::countUndeclared,
) : ExecutionInterceptor {

    override fun afterExecution(context: Context.AfterExecution, executionAttributes: ExecutionAttributes) = look(context.request(), context.response())

    /** A write whose answer got lost may have been done, and the index looks for itself. */
    override fun onExecutionFailure(context: Context.FailedExecution, executionAttributes: ExecutionAttributes) {
        val refused = (context.exception() as? AwsServiceException)?.statusCode()?.let { it in 400..499 } ?: false
        if (!refused) look(context.request(), null)
    }

    private fun look(request: SdkRequest, response: SdkResponse?) {
        val unknown = mutableSetOf<String>()
        try {
            val now = clock()
            val writes = request.rowWrites(response) ?: return
            val declared = request.overrideConfiguration().orElse(null)?.executionAttributes()?.getAttribute(INDEX_WRITE)
            for (write in writes) {
                when (val found = eventOf(write, writes, declared, now)) {
                    is Found.Event -> if (found.event.isValid) saved(found.event)
                    Found.Undeclared -> unknown += write.table
                    Found.Nothing -> Unit
                }
            }
        } catch (e: Exception) {
            runCatching {
                Metrics.count("index_write_unseen_total", 1.0, "status" to "failed")
                logger.error { "A write couldn't be looked at for the index: ${e.javaClass.simpleName}" }
            }
        }
        unknown.forEach(undeclared)
    }

    private companion object {
        fun countUndeclared(table: String) {
            runCatching {
                Metrics.count("index_write_unseen_total", 1.0, "status" to "undeclared", "kind" to table)
                logger.error { "A write to $table says neither whose it is nor how the index hears of it" }
            }
        }
    }
}

private sealed interface Found {
    class Event(val event: IndexEvent) : Found
    data object Undeclared : Found
    data object Nothing : Found
}

private enum class Change { PUT, UPDATE, DELETE, CHECK }

/** One row a request writes: its [key] or whole item, the attributes it [touches], and what it is afterwards as far as that is known ([row]). */
private class RowWrite(
    val table: String,
    val change: Change,
    val key: Map<String, AttributeValue>,
    val touches: Set<String> = emptySet(),
    /** Attributes set to a value of the request's own. */
    val sets: Map<String, AttributeValue> = emptyMap(),
    val row: Map<String, AttributeValue> = emptyMap(),
) {
    fun text(attribute: String): String? = (key[attribute] ?: row[attribute])?.s()?.takeIf { it.isNotEmpty() }
}

/** The rows this request writes; null when it only reads. */
private fun SdkRequest.rowWrites(response: SdkResponse?): List<RowWrite>? = when (this) {
    is PutItemRequest -> listOf(put(tableName(), item()))
    is UpdateItemRequest -> listOf(
        update(tableName(), key(), updateExpression(), expressionAttributeNames(), expressionAttributeValues(), (response as? UpdateItemResponse)?.attributes().orEmpty())
    )
    is DeleteItemRequest -> listOf(RowWrite(tableName(), Change.DELETE, key()))
    is TransactWriteItemsRequest -> transactItems().mapNotNull { item ->
        item.put()?.let { put(it.tableName(), it.item()) }
            ?: item.update()?.let { update(it.tableName(), it.key(), it.updateExpression(), it.expressionAttributeNames(), it.expressionAttributeValues(), emptyMap()) }
            ?: item.delete()?.let { RowWrite(it.tableName(), Change.DELETE, it.key()) }
            ?: item.conditionCheck()?.let { RowWrite(it.tableName(), Change.CHECK, it.key()) }
    }
    is BatchWriteItemRequest -> requestItems().flatMap { (table, writes) ->
        val left = (response as? BatchWriteItemResponse)?.unprocessedItems()?.get(table).orEmpty().toSet()
        writes.filterNot { it in left }.map { write ->
            write.putRequest()?.let { put(table, it.item()) } ?: RowWrite(table, Change.DELETE, write.deleteRequest().key())
        }
    }
    else -> null
}

private fun put(table: String, item: Map<String, AttributeValue>) = RowWrite(table, Change.PUT, item, item.keys, item, item)

private val NAME = Regex("""(?<![:#\w.])[#\w]+""")
private val SET_TO_VALUE = Regex("""([#\w]+)\s*=\s*(:\w+)""")
private val WORDS = setOf("SET", "REMOVE", "ADD", "DELETE", "IF_NOT_EXISTS", "LIST_APPEND")

private fun update(
    table: String, key: Map<String, AttributeValue>, expression: String?, names: Map<String, String>, values: Map<String, AttributeValue>,
    after: Map<String, AttributeValue>,
): RowWrite {
    val text = expression.orEmpty()
    return RowWrite(
        table, Change.UPDATE, key,
        touches = NAME.findAll(text).map { it.value }.filterNot { it.uppercase() in WORDS || it.first().isDigit() }.map { names[it] ?: it }.toSet(),
        sets = SET_TO_VALUE.findAll(text).mapNotNull { match -> values[match.groupValues[2]]?.let { (names[match.groupValues[1]] ?: match.groupValues[1]) to it } }.toMap(),
        row = after,
    )
}

/**
 * Attributes the indexer doesn't read: an update of nothing else is no news to it. One that isn't here counts as read, so an
 * attribute that is new costs an event too many, never one too few.
 */
private val NOT_INDEXED = mapOf(
    DynamoDBConstants.MESSAGE_TABLE to setOf("learnedFactsJson", DynamoDBConstants.CONTEXT_SNAPSHOT_FLAG, DynamoDBConstants.SYNC_SEQ_KEY),
    DynamoDBConstants.CUSTOMER_MEMORY_TABLE to
        setOf(DynamoDBConstants.MEMORY_HIT_COUNT_KEY, DynamoDBConstants.MEMORY_LAST_USED_AT_KEY, "version", "history", "rev"),
    DynamoDBConstants.INSTRUCTION_TABLE to setOf(DynamoDBConstants.INSTRUCTION_ICON_KEY, DynamoDBConstants.INSTRUCTION_COLOR_KEY),
)

private fun eventOf(write: RowWrite, together: List<RowWrite>, declared: IndexWrite?, now: Instant): Found = when (write.table) {
    DynamoDBConstants.MESSAGE_TABLE -> itemOf(write, declared) { messageOf(write, together, declared, now) }
    DynamoDBConstants.CUSTOMER_MEMORY_TABLE -> memoryOf(write, together, declared, now)
    DynamoDBConstants.INSTRUCTION_TABLE -> itemOf(write, declared) {
        versionOf(write, declared, IndexKind.INSTRUCTION, DynamoDBConstants.INSTRUCTION_ID_KEY, DynamoDBConstants.INSTRUCTION_CREATOR_KEY, now)
    }
    DynamoDBConstants.PART_TABLE -> itemOf(write, declared) {
        versionOf(write, declared, IndexKind.PART, DynamoDBConstants.PART_ID_KEY, DynamoDBConstants.PART_CREATOR_KEY, now)
    }
    DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE -> when {
        EMBEDDING_MODELS.any { write.sets[it]?.s()?.isNotBlank() == true } -> missing(write, null, now)
        write.sets[INDEX_CHATS]?.bool() == true -> missing(write, IndexKind.CONVERSATION, now)
        else -> Found.Nothing
    }
    DynamoDBConstants.CUSTOMER_API_KEY_TABLE ->
        if (write.text(DynamoDBConstants.AI_VENDOR_KEY) in EMBEDDING_VENDORS && write.sets["apiKey"]?.s()?.isNotBlank() == true) missing(write, null, now)
        else Found.Nothing
    DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE ->
        if (VECTOR_DB_ADDRESS.any { write.sets[it]?.s()?.isNotBlank() == true }) missing(write, null, now) else Found.Nothing
    else -> Found.Nothing
}

/** The names a chosen embedding model is stored under, old ones included. */
private val EMBEDDING_MODELS = listOf("embeddingModel", "embeddingModelConversations", "embeddingModelNotes")
private const val INDEX_CHATS = "indexChats"
private val EMBEDDING_VENDORS = EmbeddingVendor.entries.filter { it.embeds }.map { it.name }.toSet()
private val VECTOR_DB_ADDRESS = listOf(CustomerCredentialsRepository.VECTOR_DB_ENDPOINT, PlatformVectorDbAssignmentRepository.PLATFORM_CLUSTER_ID)

private fun missing(write: RowWrite, kind: IndexKind?, now: Instant): Found {
    val customerId = write.text(CUSTOMER_ID_KEY) ?: return Found.Nothing
    return Found.Event(IndexEvent(IndexEventType.QUEUE_MISSING, customerId, kind, occurredAt = now))
}

/** What every table's rows have in common: a deletion says that a job tells of it, and an update of what isn't indexed is nothing. */
private fun itemOf(write: RowWrite, declared: IndexWrite?, saved: () -> Found): Found = when (write.change) {
    Change.CHECK -> Found.Nothing
    Change.DELETE -> if (declared == IndexWrite.DeletedByJob) Found.Nothing else Found.Undeclared
    Change.UPDATE -> if (NOT_INDEXED[write.table].orEmpty().containsAll(write.touches - "updatedAt")) Found.Nothing else saved()
    Change.PUT -> saved()
}

private fun messageOf(write: RowWrite, together: List<RowWrite>, declared: IndexWrite?, now: Instant): Found {
    val conversationId = write.text(DynamoDBConstants.CONVERSATION_ID_KEY) ?: return Found.Undeclared
    val messageId = write.text(DynamoDBConstants.MESSAGE_ID_SORT_KEY) ?: return Found.Undeclared
    if (write.change == Change.PUT && write.row["role"]?.s() != "assistant") return Found.Nothing
    // The row of the conversation, checked or changed with the message, is under its owner.
    val owner = together.firstOrNull { it.table == DynamoDBConstants.CONVERSATION_TABLE && it.text(DynamoDBConstants.CONVERSATION_ID_KEY) == conversationId }
        ?.text(CUSTOMER_ID_KEY) ?: (declared as? IndexWrite.Of)?.customerId ?: return Found.Undeclared
    return Found.Event(IndexEvent.savedExchange(owner, conversationId, messageId, now))
}

private fun memoryOf(write: RowWrite, together: List<RowWrite>, declared: IndexWrite?, now: Instant): Found {
    val customerId = write.text(CUSTOMER_ID_KEY) ?: return Found.Undeclared
    val memoryId = write.text(DynamoDBConstants.MEMORY_ID_KEY) ?: return Found.Undeclared
    if (!memoryId.startsWith(DynamoDBConstants.MEMORY_ITEM_PREFIX)) return Found.Nothing
    val hasJob = together.any {
        it.table == DynamoDBConstants.PURGE_JOBS_TABLE && it.text("jobKey") == "${PurgeJobType.MEMORY.name}#$customerId#$memoryId"
    }
    return itemOf(write, if (hasJob) IndexWrite.DeletedByJob else declared) {
        Found.Event(IndexEvent.saved(customerId, IndexKind.MEMORY, memoryId, now))
    }
}

/** A version of an instruction or a part; it is its creator's. */
private fun versionOf(write: RowWrite, declared: IndexWrite?, kind: IndexKind, idKey: String, creatorKey: String, now: Instant): Found {
    val id = write.text(idKey) ?: return Found.Undeclared
    val creator = write.text(creatorKey) ?: (declared as? IndexWrite.Of)?.customerId ?: return Found.Undeclared
    return Found.Event(IndexEvent.saved(creator, kind, id, now))
}
