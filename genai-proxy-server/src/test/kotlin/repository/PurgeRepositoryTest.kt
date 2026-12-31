package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemResponse
import software.amazon.awssdk.services.dynamodb.model.CancellationReason
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DeleteItemResponse
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsResponse
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import software.amazon.awssdk.services.dynamodb.paginators.QueryIterable
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The deletion DynamoDB layer over a mocked client: which keys each delete
 * targets, BatchWriteItem's limit of 25 and its unprocessed items, paginated
 * reads, and the ownership condition on the profile and username.
 */
class PurgeRepositoryTest {

    private val ddb = mockk<DynamoDbClient>()
    private val repo = PurgeRepository(ddb, KotlinLogging.logger("PurgeRepositoryTest"))
    private val writes = mutableListOf<BatchWriteItemRequest>()
    private val queries = mutableListOf<QueryRequest>()
    private val transactions = mutableListOf<List<TransactWriteItem>>()
    private val updates = mutableListOf<UpdateItemRequest>()
    private val itemDeletes = mutableListOf<DeleteItemRequest>()
    private var transactionError: TransactionCanceledException? = null

    /** usedAt of the newest usage row left, by usage prefix, for the one-row newest-first lookup. */
    private val newestLeft = mutableMapOf<String, String>()

    /** Query results by "table/index"; a list of pages, each a list of items. */
    private val pages = mutableMapOf<String, List<List<Map<String, AttributeValue>>>>()

    init {
        every { ddb.queryPaginator(any<QueryRequest>()) } answers { QueryIterable(ddb, firstArg()) }
        every { ddb.query(any<QueryRequest>()) } answers {
            val request = firstArg<QueryRequest>()
            queries += request
            if (request.limit() == 1 && request.scanIndexForward() == false) {
                val usedAt = newestLeft[request.expressionAttributeValues()[":prefix"]?.s()]
                return@answers QueryResponse.builder()
                    .items(listOfNotNull(usedAt?.let { mapOf("usedAt" to s(it)) }))
                    .build()
            }
            val all = pages["${request.tableName()}/${request.indexName() ?: ""}"].orEmpty()
            val index = request.exclusiveStartKey()?.get("page")?.n()?.toInt() ?: 0
            val page = all.getOrElse(index) { emptyList() }
            QueryResponse.builder()
                .items(page)
                .apply { if (index + 1 < all.size) lastEvaluatedKey(mapOf("page" to n(index + 1))) }
                .build()
        }
        every { ddb.batchWriteItem(any<BatchWriteItemRequest>()) } answers {
            writes += firstArg<BatchWriteItemRequest>()
            BatchWriteItemResponse.builder().build()
        }
        every { ddb.transactWriteItems(any<TransactWriteItemsRequest>()) } answers {
            transactionError?.let { throw it }
            transactions += firstArg<TransactWriteItemsRequest>().transactItems()
            TransactWriteItemsResponse.builder().build()
        }
        every { ddb.updateItem(any<UpdateItemRequest>()) } answers {
            updates += firstArg<UpdateItemRequest>()
            UpdateItemResponse.builder().build()
        }
        every { ddb.deleteItem(any<DeleteItemRequest>()) } answers {
            itemDeletes += firstArg<DeleteItemRequest>()
            DeleteItemResponse.builder().build()
        }
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Int) = AttributeValue.builder().n(value.toString()).build()

    private fun deletedKeys(table: String) =
        writes.flatMap { it.requestItems()[table].orEmpty() }.map { it.deleteRequest().key() }

    @Test
    fun `deleting a conversation removes every share, its messages and its row`() = runTest {
        pages["${DynamoDBConstants.SHARED_CONVERSATIONS_TABLE}/${DynamoDBConstants.SHARED_CONVERSATIONS_GSI_KEY}"] = listOf(listOf(
            mapOf("sharedWithCustomerId" to s("PUBLIC"), "conversationId" to s("C1")),
            mapOf("sharedWithCustomerId" to s("CU9"), "conversationId" to s("C1")),
        ))
        pages["${DynamoDBConstants.MESSAGE_TABLE}/"] = listOf(
            (1..20).map { mapOf("conversationId" to s("C1"), "messageId" to s("M$it")) },
            (21..30).map { mapOf("conversationId" to s("C1"), "messageId" to s("M$it")) },
        )

        var archivedWhenRead: Boolean? = null
        every { ddb.queryPaginator(match<QueryRequest> { it.tableName() == DynamoDBConstants.MESSAGE_TABLE }) } answers {
            val request = firstArg<QueryRequest>()
            archivedWhenRead = updates.any { it.updateExpression().startsWith("SET #aa = ") } && request.consistentRead() == true
            QueryIterable(ddb, request)
        }

        val deleted = repo.deleteConversation("CU1", "C1")

        assertEquals(true, archivedWhenRead, "no message can join between the read of the messages and the row's end")
        assertEquals(33, deleted)
        assertEquals(
            listOf("PUBLIC", "CU9"),
            deletedKeys(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE).map { it.getValue("sharedWithCustomerId").s() }
        )
        val messages = writes.filter { it.requestItems().containsKey(DynamoDBConstants.MESSAGE_TABLE) }
        assertEquals(listOf(25, 4, 1), messages.map { it.requestItems().getValue(DynamoDBConstants.MESSAGE_TABLE).size })
        assertEquals(
            listOf(mapOf("customerId" to s("CU1"), "conversationId" to s("C1"))),
            deletedKeys(DynamoDBConstants.CONVERSATION_TABLE)
        )
    }

    @Test
    fun `the message the server received first is deleted last, in a write of its own`() = runTest {
        // The ids and the order of the rows say nothing about when the server received a message.
        pages["${DynamoDBConstants.MESSAGE_TABLE}/"] = listOf((1..30).map {
            mapOf("conversationId" to s("C1"), "messageId" to s("M$it"), "updatedAt" to s("2026-12-28T10:00:${if (it == 7) "00" else (it + 10).toString()}Z"))
        })

        assertEquals(30, repo.deleteMessages("C1"))

        val deleted = writes.map { write -> write.requestItems().getValue(DynamoDBConstants.MESSAGE_TABLE).map { it.deleteRequest().key().getValue("messageId").s() } }
        assertEquals(listOf(25, 4, 1), deleted.map { it.size })
        assertEquals(listOf("M7"), deleted.last())
    }

    @Test
    fun `deleting a conversation removes its context snapshots and queued folds`() = runTest {
        pages["${DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE}/"] = listOf(listOf(
            mapOf("conversationId" to s("C1"), "itemKey" to s("SNAP#A3")),
            mapOf("conversationId" to s("C1"), "itemKey" to s("PENDING#A6")),
        ))

        val deleted = repo.deleteConversation("CU1", "C1")

        assertEquals(3, deleted)
        assertEquals(listOf("SNAP#A3", "PENDING#A6"), deletedKeys(DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE).map { it.getValue("itemKey").s() })
    }

    @Test
    fun `reads ask only for the key attributes and page through every result`() = runTest {
        pages["${DynamoDBConstants.CONVERSATION_TABLE}/"] = listOf(
            listOf(mapOf("customerId" to s("CU1"), "conversationId" to s("C1"))),
            listOf(mapOf("customerId" to s("CU1"), "conversationId" to s("C2"))),
        )

        assertEquals(listOf("C1", "C2"), repo.ownedConversationIds("CU1"))

        val first = queries.first()
        assertEquals("#a0", first.projectionExpression())
        assertEquals("conversationId", first.expressionAttributeNames()["#a0"])
        assertEquals("CU1", first.expressionAttributeValues()[":v"]?.s())
    }

    @Test
    fun `a customer partition is deleted by its full key`() = runTest {
        pages["${DynamoDBConstants.CUSTOMER_NOTES_TABLE}/"] = listOf(listOf(
            mapOf("customerId" to s("CU1"), "noteKey" to s("N1"), "noteValue" to s("ignored")),
        ))

        repo.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_NOTES_TABLE, DynamoDBConstants.NOTE_KEY)

        assertEquals(
            listOf(mapOf("customerId" to s("CU1"), "noteKey" to s("N1"))),
            deletedKeys(DynamoDBConstants.CUSTOMER_NOTES_TABLE)
        )
    }

    @Test
    fun `provider stats are deleted by the account in their partition key`() = runTest {
        pages["${DynamoDBConstants.AGENT_PROVIDER_STATS_TABLE}/"] = listOf(listOf(
            mapOf("agentKey" to s("CU1"), "recordKey" to s("GR1#2026-12-01T10:00:00Z#run_1#xai#grok-4.3"), "claims" to s("3")),
        ))

        repo.deleteProviderStats("CU1")

        assertEquals(
            listOf(mapOf("agentKey" to s("CU1"), "recordKey" to s("GR1#2026-12-01T10:00:00Z#run_1#xai#grok-4.3"))),
            deletedKeys(DynamoDBConstants.AGENT_PROVIDER_STATS_TABLE)
        )
    }

    @Test
    fun `items DynamoDB leaves unprocessed are retried`() = runTest {
        pages["${DynamoDBConstants.CUSTOMER_MEMORY_TABLE}/"] = listOf(listOf(
            mapOf("customerId" to s("CU1"), "memoryId" to s("MEM#1")),
        ))
        var calls = 0
        every { ddb.batchWriteItem(any<BatchWriteItemRequest>()) } answers {
            val request = firstArg<BatchWriteItemRequest>()
            writes += request
            calls++
            BatchWriteItemResponse.builder()
                .apply { if (calls == 1) unprocessedItems(request.requestItems()) }
                .build()
        }

        repo.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_MEMORY_TABLE, DynamoDBConstants.MEMORY_ID_KEY)

        assertEquals(2, calls)
    }

    @Test
    fun `deletes that stay unprocessed fail instead of reporting success`() = runTest {
        pages["${DynamoDBConstants.CUSTOMER_MEMORY_TABLE}/"] = listOf(listOf(
            mapOf("customerId" to s("CU1"), "memoryId" to s("MEM#1")),
        ))
        every { ddb.batchWriteItem(any<BatchWriteItemRequest>()) } answers {
            BatchWriteItemResponse.builder().unprocessedItems(firstArg<BatchWriteItemRequest>().requestItems()).build()
        }

        assertFailsWith<IllegalStateException> {
            repo.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_MEMORY_TABLE, DynamoDBConstants.MEMORY_ID_KEY)
        }
    }

    @Test
    fun `the profile and username are deleted only while they still belong to the customer`() = runTest {
        val request = slot<DeleteItemRequest>()
        every { ddb.deleteItem(capture(request)) } returns DeleteItemResponse.builder().build()

        assertTrue(repo.deleteProfile("auth0|u1", "REACT_APP", "CU1"))
        assertEquals("#cid = :cid", request.captured.conditionExpression())
        assertEquals("CU1", request.captured.expressionAttributeValues()[":cid"]?.s())
        assertEquals(mapOf("sub" to s("auth0|u1"), "client" to s("REACT_APP")), request.captured.key())

        every { ddb.deleteItem(any<DeleteItemRequest>()) } throws ConditionalCheckFailedException.builder().build()
        assertFalse(repo.deleteUsername("alex-abc123", "CU1"))
    }

    @Test
    fun `an instruction goes with every version and every share`() = runTest {
        pages["${DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE}/${DynamoDBConstants.SHARED_INSTRUCTIONS_GSI_KEY}"] = listOf(listOf(
            mapOf("sharedWithCustomerId" to s("PUBLIC"), "instructionId" to s("I1")),
        ))
        pages["${DynamoDBConstants.INSTRUCTION_TABLE}/"] = listOf(listOf(
            mapOf("instructionId" to s("I1"), "version" to n(1)),
            mapOf("instructionId" to s("I1"), "version" to n(2)),
        ))

        assertEquals(3, repo.deleteInstruction("I1"))
        assertEquals(listOf(1, 2), deletedKeys(DynamoDBConstants.INSTRUCTION_TABLE).map { it.getValue("version").n().toInt() })
    }

    @Test
    fun `an instruction's rows in the parts' followers index go with it`() = runTest {
        pages["${DynamoDBConstants.PART_FOLLOWERS_TABLE}/${DynamoDBConstants.PART_FOLLOWERS_INSTRUCTION_GSI}"] = listOf(listOf(
            mapOf("partId" to s("PRT-1"), "instructionId" to s("I1")),
            mapOf("partId" to s("PRT-2"), "instructionId" to s("I1")),
        ))

        repo.deleteInstruction("I1")

        assertEquals(listOf("PRT-1", "PRT-2"), deletedKeys(DynamoDBConstants.PART_FOLLOWERS_TABLE).map { it.getValue("partId").s() })
    }

    @Test
    fun `a part goes with every version, every share and its followers rows`() = runTest {
        pages["${DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE}/${DynamoDBConstants.SHARED_INSTRUCTIONS_GSI_KEY}"] = listOf(listOf(
            mapOf("sharedWithCustomerId" to s("PUBLIC"), "instructionId" to s("PRT-1")),
        ))
        pages["${DynamoDBConstants.PART_FOLLOWERS_TABLE}/"] = listOf(listOf(
            mapOf("partId" to s("PRT-1"), "instructionId" to s("I1")),
        ))
        pages["${DynamoDBConstants.PART_TABLE}/"] = listOf(listOf(
            mapOf("partId" to s("PRT-1"), "version" to n(1)),
            mapOf("partId" to s("PRT-1"), "version" to n(2)),
        ))

        assertEquals(4, repo.deletePart("PRT-1"))
        assertEquals(listOf(1, 2), deletedKeys(DynamoDBConstants.PART_TABLE).map { it.getValue("version").n().toInt() })
        assertEquals(listOf("I1"), deletedKeys(DynamoDBConstants.PART_FOLLOWERS_TABLE).map { it.getValue("instructionId").s() })
        assertEquals(listOf("PRT-1"), deletedKeys(DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE).map { it.getValue("instructionId").s() })
    }

    @Test
    fun `a customer's parts are found through the creator index`() = runTest {
        pages["${DynamoDBConstants.PART_TABLE}/${DynamoDBConstants.PART_CREATOR_GSI}"] = listOf(listOf(
            mapOf("partId" to s("PRT-1")), mapOf("partId" to s("PRT-1")), mapOf("partId" to s("PRT-2")),
        ))

        assertEquals(setOf("PRT-1", "PRT-2"), repo.partIdsByCreator("CU1"))
    }

    @Test
    fun `the files a conversation names come from attachments and tool results`() = runTest {
        pages["${DynamoDBConstants.MESSAGE_TABLE}/"] = listOf(listOf(
            mapOf("attachments" to AttributeValue.builder().l(
                AttributeValue.builder().m(mapOf("s3Key" to s("customers/CU1/attachments/up-1"))).build()
            ).build()),
            mapOf("toolResultsJson" to s("""[{"images":[{"s3Key":"customers/CU1/attachments/pdf-1.pdf"}]}] see customers/CU1/agent-fs/x/y""")),
            mapOf("text" to s("no files")),
        ))

        assertEquals(
            setOf("customers/CU1/attachments/up-1", "customers/CU1/attachments/pdf-1.pdf"),
            repo.messageFileKeys("C1")
        )
    }

    @Test
    fun `only the conversation's own rows waiting for the vector DB are deleted`() = runTest {
        pages["${DynamoDBConstants.VECTOR_SYNC_PENDING_TABLE}/"] = listOf(listOf(
            mapOf("customerId" to s("CU1"), "itemKey" to s("conversation#M1"), "conversationId" to s("C1")),
            mapOf("customerId" to s("CU1"), "itemKey" to s("conversation#M7"), "conversationId" to s("C2")),
        ))

        assertEquals(1, repo.deletePendingVectorRows("CU1", "C1"))

        assertEquals(
            listOf(mapOf("customerId" to s("CU1"), "itemKey" to s("conversation#M1"))),
            deletedKeys(DynamoDBConstants.VECTOR_SYNC_PENDING_TABLE)
        )
        val read = queries.single()
        assertTrue(read.keyConditionExpression().contains("begins_with"))
        assertEquals("conversation#", read.expressionAttributeValues()[":prefix"]?.s())
    }

    @Test
    fun `instruction usage rows are found by the conversation's key prefix`() = runTest {
        pages["${DynamoDBConstants.INSTRUCTION_USAGE_SEEN_TABLE}/"] = listOf(listOf(
            mapOf("customerId" to s("CU1"), "convInstKey" to s("C1#I1")),
        ))

        repo.deleteInstructionUsageSeen("CU1", "C1")

        assertEquals("C1#", queries.single().expressionAttributeValues()[":prefix"]?.s())
        assertEquals(
            listOf(mapOf("customerId" to s("CU1"), "convInstKey" to s("C1#I1"))),
            deletedKeys(DynamoDBConstants.INSTRUCTION_USAGE_SEEN_TABLE)
        )
    }

    @Test
    fun `memory bookkeeping for the conversation is deleted by its two keys`() = runTest {
        repo.deleteMemoryBookkeeping("CU1", "C1")

        assertEquals(
            listOf("META#CONV#C1", "META#PENDING#C1"),
            deletedKeys(DynamoDBConstants.CUSTOMER_MEMORY_TABLE).map { it.getValue("memoryId").s() }
        )
    }

    /** Usage rows of memories u1 and u2: u1 was used in C2 once and C1 twice, u2 once in C1. */
    private fun usageRows() {
        pages["${DynamoDBConstants.CUSTOMER_MEMORY_TABLE}/"] = listOf(listOf(
            mapOf("memoryId" to s("MEMUSE#u1#t0#m0"), "conversationId" to s("C2"), "usedAt" to s("t0")),
            mapOf("memoryId" to s("MEMUSE#u1#t1#m1"), "conversationId" to s("C1"), "usedAt" to s("t1")),
            mapOf("memoryId" to s("MEMUSE#u1#t2#m2"), "conversationId" to s("C1"), "usedAt" to s("t2")),
            mapOf("memoryId" to s("MEMUSE#u2#t3#m3"), "conversationId" to s("C1"), "usedAt" to s("t3")),
        ))
        newestLeft["MEMUSE#u1#"] = "t0"
    }

    private fun canceled(vararg codes: String) = TransactionCanceledException.builder()
        .message("Transaction cancelled")
        .cancellationReasons(codes.map { CancellationReason.builder().code(it).build() })
        .build()

    @Test
    fun `deleting a conversation's memory usage takes each use off its memory's counter`() = runTest {
        usageRows()

        assertEquals(3, repo.deleteMemoryUsageOfConversation("CU1", "C1"))

        assertEquals("MEMUSE#", queries.first().expressionAttributeValues()[":prefix"]?.s())
        assertEquals(
            listOf("MEMUSE#u1#t1#m1" to "MEM#u1", "MEMUSE#u1#t2#m2" to "MEM#u1", "MEMUSE#u2#t3#m3" to "MEM#u2"),
            transactions.map { (delete, update) ->
                delete.delete().key().getValue("memoryId").s() to update.update().key().getValue("memoryId").s()
            }
        )
        val (delete, update) = transactions.first()
        assertEquals("attribute_exists(#sk)", delete.delete().conditionExpression())
        assertEquals("SET #hits = #hits - :one", update.update().updateExpression())
        assertEquals("attribute_exists(#sk) AND #hits >= :one", update.update().conditionExpression())
        assertEquals("hitCount", update.update().expressionAttributeNames()["#hits"])
    }

    @Test
    fun `lastUsedAt moves back to the newest use left, or goes when none is left`() = runTest {
        usageRows()

        repo.deleteMemoryUsageOfConversation("CU1", "C1")

        val (u1, u2) = updates
        assertEquals("MEM#u1", u1.key().getValue("memoryId").s())
        assertEquals("SET #last = :left", u1.updateExpression())
        assertEquals("t0", u1.expressionAttributeValues()[":left"]?.s())
        assertEquals("attribute_exists(#sk) AND #last = :removed", u1.conditionExpression())
        assertEquals("t2", u1.expressionAttributeValues()[":removed"]?.s())
        assertEquals("REMOVE #last", u2.updateExpression())
        assertEquals("t3", u2.expressionAttributeValues()[":removed"]?.s())
    }

    @Test
    fun `a rerun takes nothing off twice`() = runTest {
        usageRows()
        transactionError = canceled("ConditionalCheckFailed", "None")

        assertEquals(0, repo.deleteMemoryUsageOfConversation("CU1", "C1"))

        assertTrue(itemDeletes.isEmpty())
        assertTrue(updates.isEmpty())
    }

    @Test
    fun `a use of a memory that's gone is still deleted`() = runTest {
        usageRows()
        transactionError = canceled("None", "ConditionalCheckFailed")

        assertEquals(3, repo.deleteMemoryUsageOfConversation("CU1", "C1"))

        assertEquals(
            listOf("MEMUSE#u1#t1#m1", "MEMUSE#u1#t2#m2", "MEMUSE#u2#t3#m3"),
            itemDeletes.map { it.key().getValue("memoryId").s() }
        )
    }

    @Test
    fun `any other failure stops the job so it runs again`() = runTest {
        usageRows()
        transactionError = canceled("TransactionConflict", "None")

        assertFailsWith<TransactionCanceledException> { repo.deleteMemoryUsageOfConversation("CU1", "C1") }
    }

    @Test
    fun `the account purge takes the applied memory operations with the memories`() = runTest {
        pages["${DynamoDBConstants.CUSTOMER_MEMORY_TABLE}/"] = listOf(listOf(
            mapOf("customerId" to s("CU1"), "memoryId" to s("MEM#1")),
            mapOf("customerId" to s("CU1"), "memoryId" to s("MEMOP#1766570400000#ab")),
        ))

        repo.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_MEMORY_TABLE, DynamoDBConstants.MEMORY_ID_KEY)

        assertEquals(listOf("MEM#1", "MEMOP#1766570400000#ab"), deletedKeys(DynamoDBConstants.CUSTOMER_MEMORY_TABLE).map { it.getValue("memoryId").s() })
    }

    @Test
    fun `a memory's history is its change and usage rows`() = runTest {
        pages["${DynamoDBConstants.CUSTOMER_MEMORY_TABLE}/"] = listOf(listOf(
            mapOf("customerId" to s("CU1"), "memoryId" to s("MEMCHG#u1#t1#ab")),
        ))

        repo.deleteMemoryHistory("CU1", "MEM#u1")

        assertEquals(listOf("MEMCHG#u1#", "MEMUSE#u1#"), queries.map { it.expressionAttributeValues()[":prefix"]?.s() })
    }

    @Test
    fun `conversation parents map each conversation to the one it was forked from`() = runTest {
        pages["${DynamoDBConstants.CONVERSATION_TABLE}/"] = listOf(listOf(
            mapOf("conversationId" to s("C1")),
            mapOf("conversationId" to s("C2"), "parentConversationId" to s("C1")),
        ))

        assertEquals(mapOf("C1" to null, "C2" to "C1"), repo.conversationParents("CU1"))
    }
}
