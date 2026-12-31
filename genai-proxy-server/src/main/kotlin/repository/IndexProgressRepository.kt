package com.genflowly.repository

import com.genflowly.models.IndexEvent
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest

/**
 * How far the index is with a customer's deletion: the one row of the indexer's table this server may read
 * (encoding-server/services/index_progress.py).
 */
class IndexProgressRepository(private val dynamoDbClient: DynamoDbClient, private val table: String) {

    /** The deletion the row is about, by its time, and whether the indexer is done with it. */
    data class Deletion(val occurredAt: Instant, val isDone: Boolean)

    /** Null while there is no row that can be read as one: that never means done. */
    suspend fun deletionOf(customerId: String): Deletion? = withContext(Dispatchers.IO) {
        val row = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(table)
                .key(mapOf("pk" to s("deletion#$customerId"), "sk" to s("deletion")))
                .consistentRead(true)
                .build()
        ).item().orEmpty()
        val at = row["occurredAt"]?.s()?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return@withContext null
        Deletion(IndexEvent.microseconds(at), isDone = "open" !in row)
    }

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()
}
