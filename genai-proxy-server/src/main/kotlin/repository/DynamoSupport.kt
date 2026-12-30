package com.genflowly.repository

import java.math.BigDecimal
import java.math.MathContext
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.withContext
import com.genflowly.config.databaseBusy
import com.genflowly.config.requestHasStored
import com.genflowly.models.AIConfig
import software.amazon.awssdk.core.exception.SdkException
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.KeysAndAttributes
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.WriteRequest
import com.genflowly.models.AIVendor

/**
 * Cross-repository DynamoDB mechanics. Nothing in here may contain domain
 * policy — only storage plumbing shared by the per-domain repositories.
 */

/** Stamps createdAt/updatedAt (same instant) onto a new item. */
internal fun withTimestamps(base: Map<String, AttributeValue>): Map<String, AttributeValue> {
    val now = Instant.now().toString()
    return base + mapOf(
        "createdAt" to AttributeValue.builder().s(now).build(),
        "updatedAt" to AttributeValue.builder().s(now).build()
    )
}

internal fun aiConfigToAttributeValue(aiConfig: List<AIConfig>): AttributeValue =
    AttributeValue.builder()
        .l(
            aiConfig.map { config ->
                val entry = buildMap {
                    put("aiVendor", AttributeValue.builder().s(config.aiVendor.name).build())
                    put("model", AttributeValue.builder().s(config.model).build())
                    config.maxTokens?.let {
                        put("maxTokens", AttributeValue.builder().n(it.toString()).build())
                    }
                    config.thinkingLevel?.takeIf { it.isNotBlank() }?.let {
                        put("thinkingLevel", AttributeValue.builder().s(it).build())
                    }
                }
                AttributeValue.builder().m(entry).build()
            }
        )
        .build()

internal fun attributeValueToAiConfig(attributeValue: AttributeValue): List<AIConfig> =
    attributeValue.l().map { av ->
        val map = av.m()
        AIConfig(
            aiVendor = AIVendor.valueOf(map["aiVendor"]!!.s()),
            model = map["model"]!!.s(),
            maxTokens = map["maxTokens"]?.n()?.toIntOrNull(),
            thinkingLevel = map["thinkingLevel"]?.s()
        )
    }

/**
 * BatchWriteItem with retry of unprocessed (throttled) items — up to 3
 * attempts with linear backoff. One that is still partial then fails with
 * [databaseBusy]: the rows it did store are stored the same way again.
 */
internal suspend fun DynamoDbClient.batchWriteWithRetry(requestItems: Map<String, List<WriteRequest>>) {
    val storedBefore = requestHasStored()
    var request = BatchWriteItemRequest.builder().requestItems(requestItems).build()
    var response = batchWriteItem(request)
    var retries = 0
    while (response.hasUnprocessedItems() && response.unprocessedItems().isNotEmpty() && retries < 3) {
        retries++
        delay(200L * retries)
        request = BatchWriteItemRequest.builder().requestItems(response.unprocessedItems()).build()
        response = batchWriteItem(request)
    }
    if (response.hasUnprocessedItems() && response.unprocessedItems().isNotEmpty()) throw databaseBusy(storedBefore)
}

/**
 * BatchGetItem with chunking (100-key API limit) and retry of unprocessed
 * (throttled) keys — up to 3 attempts with linear backoff. Keys left over then
 * fail the read with [databaseBusy]: a row left out would read as gone.
 */
internal suspend fun DynamoDbClient.batchGetWithRetry(
    tableName: String,
    keys: List<Map<String, AttributeValue>>,
    projectionExpression: String? = null,
    expressionAttributeNames: Map<String, String>? = null,
    consistentRead: Boolean = false,
): List<Map<String, AttributeValue>> {
    val results = mutableListOf<Map<String, AttributeValue>>()
    for (chunk in keys.chunked(100)) {
        var requestKeys = chunk
        var retries = 0
        while (requestKeys.isNotEmpty()) {
            val keysAndAttributes = KeysAndAttributes.builder().keys(requestKeys).consistentRead(consistentRead)
            if (projectionExpression != null) keysAndAttributes.projectionExpression(projectionExpression)
            if (!expressionAttributeNames.isNullOrEmpty()) {
                keysAndAttributes.expressionAttributeNames(expressionAttributeNames)
            }
            val response = batchGetItem(
                BatchGetItemRequest.builder()
                    .requestItems(mapOf(tableName to keysAndAttributes.build()))
                    .build()
            )
            results.addAll(response.responses()[tableName].orEmpty())
            val unprocessed = response.unprocessedKeys()[tableName]?.keys().orEmpty()
            if (unprocessed.isEmpty()) break
            if (retries >= 3) throw databaseBusy()
            retries++
            delay(200L * retries)
            requestKeys = unprocessed
        }
    }
    return results
}

/**
 * Every row [request] matches, in the Query's own order. A Query answers at
 * most 1 MB per page (counted before its filter, so a page can hold no rows
 * and still have a next one) and names the rest only in LastEvaluatedKey.
 *
 * A `limit` on [request] sets the page size here, not how many rows come
 * back: a read that wants the first few rows calls [queryFirst], one that
 * wants a single page `query` itself. A failed page throws, so a caller never
 * mistakes some of the rows for all of them. Blocks like `query`: call it on
 * Dispatchers.IO.
 */
internal fun DynamoDbClient.queryAll(request: QueryRequest): List<Map<String, AttributeValue>> {
    val rows = mutableListOf<Map<String, AttributeValue>>()
    var page = request
    while (true) {
        val response = query(page)
        rows.addAll(response.items())
        page = request.toBuilder().exclusiveStartKey(response.nextKey() ?: return rows).build()
    }
}

/**
 * Every page [request] matches, each read once the one before it is dealt with: a reader that keeps
 * part of a row, or weighs what it keeps, holds one page (1 MB) of whole rows and no more. Fails like
 * [queryAll], and moves to Dispatchers.IO by itself.
 */
internal fun DynamoDbClient.queryPages(request: QueryRequest): Flow<QueryResponse> = flow {
    var page = request
    while (true) {
        val next = withContext(Dispatchers.IO) { query(page) }.let { emit(it); it.nextKey() } ?: return@flow
        page = request.toBuilder().exclusiveStartKey(next).build()
    }
}

/**
 * The first [count] rows [request] matches, fewer only when no more match.
 * One `query` can't promise that: its `limit` counts rows before the filter,
 * and 1 MB, measured on whole items before the projection, ends a page early.
 *
 * Each page asks for only the rows still missing, except under a filter,
 * where a `limit` would cut the rows read and not the rows answered. Blocks
 * and fails like [queryAll].
 */
internal fun DynamoDbClient.queryFirst(request: QueryRequest, count: Int): List<Map<String, AttributeValue>> {
    val rows = mutableListOf<Map<String, AttributeValue>>()
    var start: Map<String, AttributeValue>? = null
    while (rows.size < count) {
        val page = request.toBuilder()
        if (request.filterExpression() == null) page.limit(count - rows.size)
        start?.let(page::exclusiveStartKey)
        val response = query(page.build())
        rows.addAll(response.items())
        start = response.nextKey() ?: break
    }
    return rows.take(count)
}

/** Where the page after this one starts; null when this was the last. */
internal fun QueryResponse.nextKey(): Map<String, AttributeValue>? =
    lastEvaluatedKey().takeIf { hasLastEvaluatedKey() && it.isNotEmpty() }

/**
 * Whether DynamoDB refused a write for the size of what it stores, which the same write always meets again: an item over
 * 400 KB, or the items of a transaction over 4 MB. There is no error code of its own for it, so its words tell, alone or
 * as the reason a transaction was cancelled for: exactly these, since its other refusals name sizes and limits too (of an
 * expression, of a key) or quote the request. How DynamoDB counts an item is its own, so nothing here counts bytes.
 */
internal fun Throwable.isTooLargeForDynamoDb(): Boolean = calledInvalid(TOO_LARGE)

/** Whether DynamoDB refused a request for an id longer than a key may be: no text is too long, and nobody made such an id by writing. */
internal fun Throwable.hasTooLongKeyForDynamoDb(): Boolean = calledInvalid(TOO_LONG_KEY)

private fun Throwable.calledInvalid(words: Regex): Boolean = when (this) {
    is TransactionCanceledException -> cancellationReasons().any { it.code() == "ValidationError" && it.message()?.matches(words) == true }
    is DynamoDbException -> awsErrorDetails()?.errorCode() == "ValidationException" && awsErrorDetails()?.errorMessage()?.matches(words) == true
    else -> false
}

/** Whether DynamoDB refused a write for what it is: its size, its form. The same write meets that again; one of fewer rows may not. */
internal fun DynamoDbException.isRefusedAsInvalid(): Boolean =
    if (this is TransactionCanceledException) cancellationReasons().any { it.code() == "ValidationError" }
    else awsErrorDetails()?.errorCode() == "ValidationException"

/**
 * Whether this failure is a database call's that may go through another time. A request DynamoDB calls invalid is none:
 * it is refused every time.
 */
internal fun Throwable.isFailedDatabaseCall(): Boolean = generateSequence(this) { it.cause }.take(8).firstOrNull { it is SdkException }
    ?.let { (it as? DynamoDbException)?.awsErrorDetails()?.errorCode() != "ValidationException" } ?: false

private val TOO_LARGE = Regex(
    "Item size (to update )?has exceeded the maximum allowed size.*|One or more parameter values were invalid: Size limit exceeded.*|Transaction payload size cannot exceed .*",
    RegexOption.DOT_MATCHES_ALL,
)

private val TOO_LONG_KEY = Regex(
    "One or more parameter values were invalid: Size of (hashkey|rangekey) has exceeded .*|Hash primary key values must be under \\d+ bytes.*",
    RegexOption.DOT_MATCHES_ALL,
)

/**
 * [text] as a number DynamoDB stores, rounded to the 38 digits it keeps; null when it isn't one, or is larger or
 * smaller than DynamoDB takes. The length is checked before the text is read: reading one of millions of digits takes minutes.
 */
internal fun dynamoNumber(text: String): BigDecimal? {
    if (text.length > MAX_NUMBER_CHARS) return null
    val number = text.toBigDecimalOrNull()?.round(MathContext(DYNAMO_DIGITS)) ?: return null
    if (number.signum() == 0) return BigDecimal.ZERO
    return number.takeIf { it.precision().toLong() - it.scale() - 1 in DYNAMO_EXPONENTS }
}

private const val MAX_NUMBER_CHARS = 200
private const val DYNAMO_DIGITS = 38
private val DYNAMO_EXPONENTS = -130L..125L
