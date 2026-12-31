package com.genflowly.repository

import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE
import com.genflowly.DynamoDBConstants.KEY_SAVED_AT
import com.genflowly.DynamoDBConstants.KEY_SET_ON
import com.genflowly.DynamoDBConstants.TOOL_CREDENTIALS_KEY
import com.genflowly.DynamoDBConstants.TOOL_KEY_ADDRESSES_KEY
import com.genflowly.DynamoDBConstants.TOOL_TYPE_KEY
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.Delete
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.ReturnValuesOnConditionCheckFailure
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import java.time.Duration
import java.time.Instant

/**
 * Where a customer's keys are stored, and which attributes are the key there: the first is set whenever a key is.
 * AI providers' and embedding keys are in [VENDOR], the search key and connectors' in [TOOL].
 */
enum class KeyPlace(val table: String, val sortKey: String?, val key: List<String>) {
    VENDOR(CUSTOMER_API_KEY_TABLE, AI_VENDOR_KEY, listOf("apiKey")),
    VECTOR_DB(
        CUSTOMER_VECTOR_DB_CONFIG_TABLE, null,
        listOf(CustomerCredentialsRepository.VECTOR_DB_ENDPOINT, CustomerCredentialsRepository.VECTOR_DB_TOKEN),
    ),
    TOOL(CUSTOMER_TOOL_CREDENTIALS_TABLE, TOOL_TYPE_KEY, listOf(TOOL_CREDENTIALS_KEY));

    fun holdsKey(row: Map<String, AttributeValue>): Boolean = !row[key.first()]?.s().isNullOrBlank()

    /**
     * The version of the key in [row], which is when it was saved; null without a key. The Macs take the later of two keys by it, and
     * an app names the key it knew by it. One never stamped counts as saved when its row was made, or at the epoch.
     */
    fun savedAt(row: Map<String, AttributeValue>): String? {
        if (!holdsKey(row)) return null
        fun instant(attribute: String) = row[attribute]?.s()?.let { runCatching { Instant.parse(it) }.getOrNull() }
        return (instant(KEY_SAVED_AT) ?: instant("createdAt") ?: Instant.EPOCH).toString()
    }
}

/** What became of a key that was to be stored. */
sealed interface KeySave {
    /** [row] with the key and the version this write left: one read afterwards may hold somebody else's key. */
    data class Saved(val row: Map<String, AttributeValue>) : KeySave

    /** Nothing written: the stored key isn't the one the sender knew. */
    data object AnotherKey : KeySave

    /** Nothing written: the stored key has its own list of addresses and the new one came without any. */
    data object Listed : KeySave
}

/**
 * Stores a customer's key, of whatever kind. Nothing else puts one there, so what a key may replace is decided once, in [verdict].
 * (encoding-server/scripts/bind_kms_encryption_context.py encrypts the stored one anew: that is the same key, of the same version.)
 *
 * A key's version ([KeyPlace.savedAt]) moves only when another key takes its place, and always to a later one, whatever this server's
 * clock says. What is stored beside a key never moves it, and gives the row no time of its own: every time on it is a key's.
 */
class StoredKeys(private val dynamoDbClient: DynamoDbClient, private val clock: () -> Instant = Instant::now) {

    private enum class Verdict { REPLACES, THE_SAME, ANOTHER }

    /**
     * What a [key] is to the one stored in [row] when its sender knew the version [known].
     *
     * The same ciphertext is the same key: an app sends it again when the answer to a save was lost. A sender that names no version
     * replaces any key: an app from before the field, or one where the person types the key while it is online.
     */
    private fun verdict(place: KeyPlace, row: Map<String, AttributeValue>, key: List<String?>, known: String?): Verdict = when {
        !place.holdsKey(row) -> Verdict.REPLACES
        place.key.map { row[it]?.s() } == key -> Verdict.THE_SAME
        known == null || known == place.savedAt(row) -> Verdict.REPLACES
        else -> Verdict.ANOTHER
    }

    /**
     * Stores [key], the values of [KeyPlace.key], in the row [name] of [customerId], and [beside] it whatever belongs to it (null
     * removes it): one UpdateItem by the table key, on condition that the row still holds the key the verdict was about, of the version
     * the new one has to come after. With [unlessListed] it replaces no key that has a list of addresses.
     */
    suspend fun save(
        place: KeyPlace, customerId: String, name: String?, key: List<String?>, known: String?, setOn: String,
        beside: Map<String, AttributeValue?> = emptyMap(), unlessListed: Boolean = false,
    ): KeySave = checkNotNull(store(place, customerId, name, key, known, setOn, beside, unlessListed, from = null))

    /**
     * As [save], for a key that waits elsewhere: [from] takes it away from there in the same transaction, on condition that it still
     * waits. Null, and nothing written, when it doesn't: whoever took it away meanwhile meant it not to be stored.
     */
    suspend fun saveFrom(
        from: Delete, place: KeyPlace, customerId: String, name: String?, key: List<String?>, known: String?, setOn: String,
        beside: Map<String, AttributeValue?> = emptyMap(),
    ): KeySave? = store(place, customerId, name, key, known, setOn, beside, unlessListed = false, from)

    private suspend fun store(
        place: KeyPlace, customerId: String, name: String?, key: List<String?>, known: String?, setOn: String,
        beside: Map<String, AttributeValue?>, unlessListed: Boolean, from: Delete?,
    ): KeySave? = withContext(Dispatchers.IO) {
        val id = idOf(place, customerId, name)
        var row = read(place, id)
        repeat(TRIES) {
            val verdict = verdict(place, row, key, known)
            if (verdict == Verdict.ANOTHER) return@withContext KeySave.AnotherKey
            if (unlessListed && KeyAddressList.read(row) != null) return@withContext KeySave.Listed

            val version: Map<String, AttributeValue?> =
                if (verdict == Verdict.THE_SAME) emptyMap() else mapOf(KEY_SAVED_AT to s(later(place.savedAt(row))), KEY_SET_ON to s(setOn))
            val written = place.key.zip(key.map { it?.let(::s) }).toMap() + beside + version
            val asRead = place.key + KEY_SAVED_AT + listOfNotNull(TOOL_KEY_ADDRESSES_KEY.takeIf { unlessListed })
            val update = update(place, id, written, asRead.associateWith { row[it] })
            try {
                if (from == null) return@withContext KeySave.Saved(dynamoDbClient.updateItem(update).attributes())
                dynamoDbClient.transactWriteItems(together(from, update))
                // A transaction doesn't answer with the row; what it was conditional on makes the key and its version these.
                return@withContext KeySave.Saved((row + written).mapNotNull { (attribute, value) -> value?.let { attribute to it } }.toMap())
            } catch (e: ConditionalCheckFailedException) {
                row = e.item().orEmpty()
            } catch (e: TransactionCanceledException) {
                // Of the two writes of [together], in its order; an answer can come without them.
                val reasons = e.cancellationReasons()
                if (reasons.getOrNull(0)?.code() == CONDITION_FAILED) return@withContext null
                row = reasons.getOrNull(1)?.takeIf { it.code() == CONDITION_FAILED }?.item() ?: throw e
            }
        }
        // Every try was overtaken by a write of somebody else's.
        KeySave.AnotherKey
    }

    /**
     * Removes the row [name] of [customerId] with its key of version [known]: one DeleteItem by the table key, on condition that the row
     * still holds what was read. False, and nothing removed, when it holds another key; a row without one goes.
     */
    suspend fun remove(place: KeyPlace, customerId: String, name: String?, known: String): Boolean = withContext(Dispatchers.IO) {
        val id = idOf(place, customerId, name)
        var row = read(place, id)
        repeat(TRIES) {
            if (place.holdsKey(row) && place.savedAt(row) != known) return@withContext false
            val asRead = Unchanged((place.key + KEY_SAVED_AT).associateWith { row[it] })
            try {
                dynamoDbClient.deleteItem(
                    DeleteItemRequest.builder().tableName(place.table).key(id)
                        .conditionExpression(asRead.condition).expressionAttributeNames(asRead.names)
                        .expressionAttributeValues(asRead.values.ifEmpty { null })
                        .returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
                        .overrideConfiguration { it.apiCallTimeout(WRITTEN_WITHIN) }.build()
                )
                return@withContext true
            } catch (e: ConditionalCheckFailedException) {
                row = e.item().orEmpty()
            }
        }
        // Every try was overtaken by a write of somebody else's.
        false
    }

    /** The condition that a row still holds these attributes as they were read (null: isn't there). */
    private class Unchanged(asRead: Map<String, AttributeValue?>) {
        private val numbered = asRead.entries.withIndex()
        val names = numbered.associate { (i, entry) -> "#r$i" to entry.key }
        val values = numbered.mapNotNull { (i, entry) -> entry.value?.let { ":r$i" to it } }.toMap()
        val condition = numbered.joinToString(" AND ") { (i, entry) -> if (entry.value == null) "attribute_not_exists(#r$i)" else "#r$i = :r$i" }
    }

    /** The version of [key], the values of [KeyPlace.key], if that is the key stored in the row [name] of [customerId]; null otherwise. */
    suspend fun savedAt(place: KeyPlace, customerId: String, name: String?, key: List<String?>): String? = withContext(Dispatchers.IO) {
        val row = read(place, idOf(place, customerId, name))
        if (verdict(place, row, key, known = null) == Verdict.THE_SAME) place.savedAt(row) else null
    }

    private fun idOf(place: KeyPlace, customerId: String, name: String?): Map<String, AttributeValue> = buildMap {
        put(CUSTOMER_ID_KEY, s(customerId))
        place.sortKey?.let { put(it, s(checkNotNull(name))) }
    }

    /** One GetItem by the table key, which sees every write before it. */
    private fun read(place: KeyPlace, id: Map<String, AttributeValue>): Map<String, AttributeValue> =
        dynamoDbClient.getItem(GetItemRequest.builder().tableName(place.table).key(id).consistentRead(true).build()).item().orEmpty()

    private fun later(replaced: String?): String {
        val now = clock()
        return (replaced?.let { maxOf(now, Instant.parse(it).plusNanos(1_000)) } ?: now).toString()
    }

    private fun together(from: Delete, update: UpdateItemRequest): TransactWriteItemsRequest {
        val stored = Update.builder().tableName(update.tableName()).key(update.key())
            .updateExpression(update.updateExpression()).conditionExpression(update.conditionExpression())
            .expressionAttributeNames(update.expressionAttributeNames()).expressionAttributeValues(update.expressionAttributeValues())
            .returnValuesOnConditionCheckFailure(update.returnValuesOnConditionCheckFailure()).build()
        return TransactWriteItemsRequest.builder()
            .transactItems(TransactWriteItem.builder().delete(from).build(), TransactWriteItem.builder().update(stored).build())
            .overrideConfiguration { it.apiCallTimeout(WRITTEN_WITHIN) }.build()
    }

    /** Writes [written] (null removes the attribute) while every attribute of [asRead] is as it was read (null: isn't there). */
    private fun update(
        place: KeyPlace, id: Map<String, AttributeValue>, written: Map<String, AttributeValue?>, asRead: Map<String, AttributeValue?>,
    ): UpdateItemRequest {
        val names = (written.keys + asRead.keys).withIndex().associate { (i, attribute) -> attribute to "#a$i" }
        val values = mutableMapOf<String, AttributeValue>()
        fun bind(prefix: String, attribute: String, value: AttributeValue): String =
            ":$prefix${names.getValue(attribute).drop(1)}".also { values[it] = value }

        val sets = written.mapNotNull { (attribute, value) -> value?.let { "${names[attribute]} = ${bind("new_", attribute, it)}" } } +
            listOfNotNull(written[KEY_SAVED_AT]?.let { "createdAt = if_not_exists(createdAt, ${bind("new_", KEY_SAVED_AT, it)})" })
        val removes = written.filterValues { it == null }.keys.map { names.getValue(it) }
        return UpdateItemRequest.builder().tableName(place.table).key(id)
            .updateExpression(
                "SET " + sets.joinToString(", ") +
                    if (removes.isEmpty()) "" else " REMOVE " + removes.joinToString(", ")
            )
            .conditionExpression(
                asRead.entries.joinToString(" AND ") { (attribute, value) ->
                    if (value == null) "attribute_not_exists(${names[attribute]})" else "${names[attribute]} = ${bind("read_", attribute, value)}"
                }
            )
            .returnValues(ReturnValue.ALL_NEW).returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
            .expressionAttributeNames(names.entries.associate { (attribute, name) -> name to attribute })
            .expressionAttributeValues(values).overrideConfiguration { it.apiCallTimeout(WRITTEN_WITHIN) }.build()
    }

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()

    companion object {
        /**
         * A key's version is the time before its write, so the write, all its tries together, is given up after this. A reader that
         * goes back further than this from its last read misses no key.
         */
        val WRITTEN_WITHIN: Duration = Duration.ofSeconds(45)
        private const val TRIES = 10
        private const val CONDITION_FAILED = "ConditionalCheckFailed"
    }
}
