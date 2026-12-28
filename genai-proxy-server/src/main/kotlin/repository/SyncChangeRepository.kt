package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.ENTITY_KEY
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSION_KEY
import com.genflowly.DynamoDBConstants.SYNC_SEQ_KEY
import java.time.Instant
import kotlinx.coroutines.CancellationException
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem

/** One item that changed for an account: which, its number on the account's sync sequence, and when. */
data class SyncChange(val table: String, val itemId: String, val seq: Long, val at: String)

/**
 * The Build sync's feed of the instructions and parts an account sees: one
 * marker per account and item, renumbered on that account's sync sequence
 * ([BuildSyncSequenceRepository]) whenever the item changes for it (a
 * commit, a re-render, a share or unshare, a delete), so a pull after a
 * cursor answers exactly what changed for that account, items shared with
 * it included. Kept in EntityVersions under "SYNC#<customerId>", with the
 * account as customerId, so the account purge finds them.
 */
class SyncChangeRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val sequence: BuildSyncSequenceRepository,
    private val logger: KLogger,
) {

    /** Renumbers [table]'s [itemId] for each of [customerIds]; a failure is logged, the change it rides on stands. */
    suspend fun mark(customerIds: Collection<String>, table: String, itemId: String, at: Instant = Instant.now()) {
        for (customerId in customerIds.distinct()) {
            try {
                sequence.allocate(customerId) { seq ->
                    listOf(
                        TransactWriteItem.builder().put(
                            Put.builder().tableName(ENTITY_VERSIONS_TABLE).item(
                                mapOf(
                                    ENTITY_KEY to s(feedKey(customerId)),
                                    ENTITY_VERSION_KEY to s("$table#$itemId"),
                                    CUSTOMER_ID_KEY to s(customerId),
                                    SYNC_SEQ_KEY to AttributeValue.builder().n(seq.toString()).build(),
                                    UPDATED_AT to s(at.toString()),
                                )
                            ).build()
                        ).build()
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.error(e) { "Build sync: couldn't mark $table $itemId changed for $customerId; their Mac sees it on the next history pull" }
            }
        }
    }

    /** The items numbered in ([since], [upper]] for [customerId], the lowest first ([LowestNumbered]). */
    suspend fun changes(customerId: String, since: Long, upper: Long): NumberedRows<SyncChange> {
        val lowest = LowestNumbered<SyncChange>(since, upper)
        dynamoDbClient.queryPages(
            QueryRequest.builder()
                .tableName(ENTITY_VERSIONS_TABLE)
                .keyConditionExpression("#k = :k")
                .expressionAttributeNames(mapOf("#k" to ENTITY_KEY))
                .expressionAttributeValues(mapOf(":k" to s(feedKey(customerId))))
                .consistentRead(true)
                .build()
        ).collect { page ->
            page.items().forEach { item ->
                val (table, itemId) = item[ENTITY_VERSION_KEY]?.s()?.split('#', limit = 2)?.takeIf { it.size == 2 } ?: return@forEach
                val seq = item[SYNC_SEQ_KEY]?.n()?.toLongOrNull() ?: return@forEach
                lowest.add(seq, SyncChange(table, itemId, seq, item[UPDATED_AT]?.s().orEmpty()))
            }
        }
        return lowest.rows()
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private companion object {
        const val UPDATED_AT = "updatedAt"
        fun feedKey(customerId: String) = "SYNC#$customerId"
    }
}
