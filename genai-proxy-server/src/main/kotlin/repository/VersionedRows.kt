package com.genflowly.repository

import com.genflowly.DynamoDBConstants.ITEM_SYNC_CLIENT_ID_KEY
import com.genflowly.utils.PARALLEL_READS
import com.genflowly.utils.mapConcurrently
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnConsumedCapacity

/**
 * An instruction's or a part's newest version without its text: what a list sorts, filters and pages
 * by before it reads any. [name] is a part's, which is short; an instruction's can be as long as its
 * text, so it is null.
 */
data class ItemHead(
    val id: String,
    val version: Int,
    val creator: String,
    val createdAt: String? = null,
    val updatedAt: String? = null,
    val name: String? = null,
    /** What the row takes in the table, rounded up to 4 KB; null for one found on an [indexPage]. */
    val storedBytes: Long? = null,
    /** The page of its creator's index the row was found on: a Query says only what a page's rows take together. */
    val indexPage: IndexPage? = null,
) {
    class IndexPage(val storedBytes: Long)

    companion object {
        /** By how much [storedBytes] may be more than the row. */
        const val STORED_ROUNDING_BYTES = 4L * 1024
    }
}

/**
 * The reads Instructions and Parts share: tables of whole texts, one row per (id, version), never
 * changed, with an index by creator. None of them holds more than about 1 MB of rows at a time.
 */
internal class VersionedRows(
    private val dynamoDbClient: DynamoDbClient,
    private val table: String,
    private val idKey: String,
    private val versionKey: String,
    private val creatorKey: String,
    private val creatorIndex: String,
    private val nameKey: String? = null,
) {
    private val headKeys = listOfNotNull(idKey, versionKey, creatorKey, "createdAt", "updatedAt", nameKey)

    /** [id]'s newest version: a Query on the table key, one row, without its text. */
    suspend fun head(id: String, consistent: Boolean = false): ItemHead? = withContext(Dispatchers.IO) {
        if (id.isBlank()) return@withContext null
        val response = dynamoDbClient.query(
            projected(idKey, id, headKeys).scanIndexForward(false).limit(1).consistentRead(consistent).build()
        )
        val stored = response.consumedCapacity()?.capacityUnits()?.let { (it * READ_UNIT_BYTES * if (consistent) 1 else 2).toLong() }
        response.items().firstOrNull()?.let { headOf(it, storedBytes = stored ?: MAX_ROW_BYTES) }
    }

    /** The newest version of each of [ids] that exists, in their order. */
    suspend fun heads(ids: Collection<String>): List<ItemHead> = ids.distinct().mapConcurrently(PARALLEL_READS) { head(it) }.filterNotNull()

    /** Who made each of [ids] that exists, by id, one made a moment ago included. */
    suspend fun creatorsOf(ids: Collection<String>): Map<String, String> =
        ids.distinct().mapConcurrently(PARALLEL_READS) { head(it, consistent = true) }.filterNotNull().associate { it.id to it.creator }

    /**
     * The newest version of every item [creator] made: a Query on [creatorIndex], folded a page at a
     * time. [found] hears how many more items each page adds, so a caller can stop at too many.
     */
    suspend fun headsBy(creator: String, found: (Int) -> Unit = {}): List<ItemHead> {
        val newest = linkedMapOf<String, ItemHead>()
        dynamoDbClient.queryPages(projected(creatorKey, creator, headKeys, creatorIndex).build()).collect { page ->
            val stored = page.consumedCapacity()?.capacityUnits()?.let { (it * READ_UNIT_BYTES * 2).toLong() }
            val indexPage = ItemHead.IndexPage(stored ?: PAGE_BYTES)
            val before = newest.size
            page.items().forEach { item ->
                val head = headOf(item, indexPage = indexPage) ?: return@forEach
                val known = newest[head.id]
                if (known == null || known.version < head.version) {
                    newest.remove(head.id)
                    newest[head.id] = head
                }
            }
            found(newest.size - before)
        }
        return newest.values.toList()
    }

    /** Every version of every item [creator] made, whole. */
    fun <T : Any> versionsBy(creator: String, parse: (Map<String, AttributeValue>) -> T?): Flow<T> = flow {
        val request = QueryRequest.builder().tableName(table).indexName(creatorIndex).keyConditionExpression("#k = :k")
            .expressionAttributeNames(mapOf("#k" to creatorKey)).expressionAttributeValues(mapOf(":k" to s(creator))).build()
        dynamoDbClient.queryPages(request).collect { page -> page.items().forEach { item -> parse(item)?.let { emit(it) } } }
    }

    /**
     * The whole versions [heads] name, in their order, read in groups that take about one Query page
     * together ([groups]). [cached] answers one without a read. One that is gone is left out.
     */
    fun <T : Any> rowsOf(heads: List<ItemHead>, cached: (ItemHead) -> T?, parse: (Map<String, AttributeValue>) -> T?): Flow<T> = flow {
        for (group in groups(heads)) {
            val found = HashMap<Pair<String, Int>, T>()
            group.forEach { head -> cached(head)?.let { found[head.key] = it } }
            val missing = group.filter { it.key !in found }
            if (missing.isNotEmpty()) {
                val keys = missing.map { keyOf(it.id, it.version) }
                withContext(Dispatchers.IO) { dynamoDbClient.batchGetWithRetry(table, keys) }.forEach { item ->
                    val key = (item[idKey]?.s() ?: return@forEach) to (item[versionKey]?.n()?.toInt() ?: return@forEach)
                    parse(item)?.let { found[key] = it }
                }
                // The replica that answered can lack a new row; each one missing is read alone, consistently.
                missing.filter { it.key !in found }.forEach { head -> row(head.id, head.version)?.let(parse)?.let { found[head.key] = it } }
            }
            group.forEach { head -> found.remove(head.key)?.let { emit(it) } }
        }
    }

    private suspend fun row(id: String, version: Int): Map<String, AttributeValue>? = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(GetItemRequest.builder().tableName(table).key(keyOf(id, version)).consistentRead(true).build())
            .item()?.takeIf { it.isNotEmpty() }
    }

    /**
     * The highest version among [creator]'s items whose attributes are exactly [filter]'s. DynamoDB
     * compares the texts, so none of them comes here.
     */
    suspend fun findBy(creator: String, filter: Map<String, String>): ItemHead? {
        val names = filter.keys.withIndex().associate { (i, key) -> key to "#f$i" }
        val request = projected(creatorKey, creator, headKeys, creatorIndex, names.entries.associate { (key, alias) -> alias to key })
            .filterExpression(names.values.joinToString(" AND ") { "$it = :${it.drop(1)}" })
            .expressionAttributeValues(mapOf(":k" to s(creator)) + names.entries.associate { (key, alias) -> ":${alias.drop(1)}" to s(filter.getValue(key)) })
            .build()
        var best: ItemHead? = null
        dynamoDbClient.queryPages(request).collect { page ->
            page.items().mapNotNull { headOf(it) }.forEach { head -> if (head.version > (best?.version ?: -1)) best = head }
        }
        return best
    }

    /** The Mac's own id the item was made with, kept on its first version. */
    suspend fun syncClientIdOf(id: String): String? = attributesOf(id, 1, listOf(ITEM_SYNC_CLIENT_ID_KEY))[ITEM_SYNC_CLIENT_ID_KEY]

    /** Those of [attributes] that [id]'s [version], or its newest, has, all of them strings. */
    suspend fun attributesOf(id: String, version: Int?, attributes: List<String>): Map<String, String> = withContext(Dispatchers.IO) {
        if (id.isBlank()) return@withContext emptyMap()
        val row = if (version == null) {
            dynamoDbClient.query(projected(idKey, id, attributes).scanIndexForward(false).limit(1).build()).items().firstOrNull()
        } else {
            val names = attributes.withIndex().associate { (i, attribute) -> "#c$i" to attribute }
            dynamoDbClient.getItem(
                GetItemRequest.builder().tableName(table).key(keyOf(id, version))
                    .projectionExpression(names.keys.joinToString(", ")).expressionAttributeNames(names).build()
            ).item()
        }
        attributes.mapNotNull { attribute -> row?.get(attribute)?.s()?.let { attribute to it } }.toMap()
    }

    /** [heads] in their order, in groups whose rows take one page (1 MB, and at most one row over) together. */
    private fun groups(heads: List<ItemHead>): List<List<ItemHead>> {
        val groups = mutableListOf<List<ItemHead>>()
        var group = mutableListOf<ItemHead>()
        var bytes = 0L
        val pages = mutableSetOf<ItemHead.IndexPage>()
        for (head in heads) {
            fun more() = head.indexPage?.let { if (it in pages) 0 else it.storedBytes } ?: head.storedBytes ?: MAX_ROW_BYTES
            if (group.isNotEmpty() && (group.size == MAX_GROUP || bytes + more() > PAGE_BYTES)) {
                groups += group
                group = mutableListOf()
                bytes = 0
                pages.clear()
            }
            bytes += more()
            head.indexPage?.let { pages += it }
            group += head
        }
        if (group.isNotEmpty()) groups += group
        return groups
    }

    private fun projected(key: String, value: String, attributes: List<String>, index: String? = null, extraNames: Map<String, String> = emptyMap()): QueryRequest.Builder {
        val aliases = attributes.withIndex().associate { (i, name) -> "#p$i" to name }
        return QueryRequest.builder()
            .tableName(table)
            .indexName(index)
            .keyConditionExpression("#k = :k")
            .projectionExpression(aliases.keys.joinToString())
            .expressionAttributeNames(aliases + ("#k" to key) + extraNames)
            .expressionAttributeValues(mapOf(":k" to s(value)))
            .returnConsumedCapacity(ReturnConsumedCapacity.TOTAL)
    }

    private fun headOf(item: Map<String, AttributeValue>, storedBytes: Long? = null, indexPage: ItemHead.IndexPage? = null): ItemHead? {
        return ItemHead(
            id = item[idKey]?.s() ?: return null,
            version = item[versionKey]?.n()?.toInt() ?: 1,
            creator = item[creatorKey]?.s() ?: return null,
            createdAt = item["createdAt"]?.s(),
            updatedAt = item["updatedAt"]?.s(),
            name = nameKey?.let { item[it]?.s() },
            storedBytes = storedBytes,
            indexPage = indexPage,
        )
    }

    private val ItemHead.key get() = id to version
    private fun keyOf(id: String, version: Int) = mapOf(idKey to s(id), versionKey to AttributeValue.builder().n(version.toString()).build())
    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private companion object {
        const val READ_UNIT_BYTES = 4 * 1024
        /** The most one Query page, and one row, can take in DynamoDB. */
        const val PAGE_BYTES = 1024L * 1024
        const val MAX_ROW_BYTES = 400L * 1024
        const val MAX_GROUP = 100
    }
}
