package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.models.Space
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemResponse
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The listing GSI's Limit counts rows read before the archived filter, so one read can
 * come back short or empty with more behind it. The repository keeps reading until the
 * page is full or the rows run out. The chat listing's index holds build rows too, which
 * only the base table says (the index projection has no space): they are dropped after
 * each read's batch-get, and the page keeps filling.
 */
class ConversationListingPageTest {

    private val cust = "cust-1"
    private val client = mockk<DynamoDbClient>()
    private val repository = ConversationRepository(
        client, mockk<KLogger>(relaxed = true), mockk<UsageRollupRepository>(relaxed = true)
    )

    private fun s(v: String): AttributeValue = AttributeValue.builder().s(v).build()

    private fun row(id: String) = mapOf(
        DynamoDBConstants.CUSTOMER_ID_KEY to s(cust),
        DynamoDBConstants.CONVERSATION_ID_KEY to s(id),
        "updatedAt" to s("2026-11-01T00:00:00Z")
    )

    private fun key(id: String) = mapOf(
        DynamoDBConstants.CUSTOMER_ID_KEY to s(cust),
        DynamoDBConstants.CONVERSATION_ID_KEY to s(id),
        "updatedAt" to s("2026-11-01T00:00:00Z")
    )

    private fun read(ids: List<String>, nextKey: String? = null, key: (String) -> Map<String, AttributeValue> = ::key): QueryResponse {
        val builder = QueryResponse.builder().items(ids.map(::row))
        nextKey?.let { builder.lastEvaluatedKey(key(it)) }
        return builder.build()
    }

    /**
     * Serves [reads] to the [index] in order and records each listing request. The
     * base-table batch-get answers every asked row, with space build for [buildIds]; each is the account's own.
     */
    private fun stub(
        vararg reads: QueryResponse,
        index: String = DynamoDBConstants.CONVERSATION_CUSTOMER_UPDATED_GSI_KEY,
        buildIds: Set<String> = emptySet(),
        baseRows: Boolean = false
    ): MutableList<QueryRequest> {
        val requests = mutableListOf<QueryRequest>()
        var next = 0
        every { client.query(any<QueryRequest>()) } answers {
            val request = firstArg<QueryRequest>()
            if (request.indexName() == index) {
                requests += request
                reads[minOf(next++, reads.lastIndex)]
            } else {
                QueryResponse.builder().items(emptyList()).build()
            }
        }
        every { client.getItem(any<GetItemRequest>()) } answers { GetItemResponse.builder().item(firstArg<GetItemRequest>().key()).build() }
        every { client.batchGetItem(any<BatchGetItemRequest>()) } answers {
            val asked = firstArg<BatchGetItemRequest>().requestItems().getValue(DynamoDBConstants.CONVERSATION_TABLE)
            val rows = if (!baseRows && buildIds.isEmpty()) emptyList() else asked.keys().map { key ->
                val id = key.getValue(DynamoDBConstants.CONVERSATION_ID_KEY).s()
                if (id in buildIds) key + (DynamoDBConstants.SPACE_KEY to s("build")) else key
            }
            BatchGetItemResponse.builder().responses(mapOf(DynamoDBConstants.CONVERSATION_TABLE to rows)).build()
        }
        return requests
    }

    @Test
    fun `reads past an all-archived read to fill the page`() = runTest {
        val requests = stub(
            read(emptyList(), nextKey = "archived-2"),
            read(listOf("conv-1", "conv-2"), nextKey = "conv-2")
        )

        val page = repository.getConversationsByCustomerPaginated(cust, pageSize = 2)

        assertEquals(listOf("conv-1", "conv-2"), page.conversations.map { it.conversationId })
        assertEquals(2, requests.size)
        assertEquals("archived-2", requests[1].exclusiveStartKey()[DynamoDBConstants.CONVERSATION_ID_KEY]?.s())
    }

    @Test
    fun `asks only for the rows still missing, so the key stays on the last row returned`() = runTest {
        val requests = stub(
            read(listOf("conv-1"), nextKey = "archived-1"),
            read(listOf("conv-2"), nextKey = "conv-2")
        )

        val page = repository.getConversationsByCustomerPaginated(cust, pageSize = 2)

        assertEquals(listOf(2, 1), requests.map { it.limit() })
        val token = Json.decodeFromString<Map<String, String>>(page.lastEvaluatedKey!!)
        assertEquals("conv-2", token[DynamoDBConstants.CONVERSATION_ID_KEY])
    }

    @Test
    fun `stops when the rows run out and reports no next page`() = runTest {
        stub(read(listOf("conv-1"), nextKey = "archived-1"), read(emptyList()))

        val page = repository.getConversationsByCustomerPaginated(cust, pageSize = 5)

        assertEquals(listOf("conv-1"), page.conversations.map { it.conversationId })
        assertNull(page.lastEvaluatedKey)
    }

    @Test
    fun `a long run of archived rows ends in a short page with its key`() = runTest {
        val requests = stub(read(emptyList(), nextKey = "archived"))

        val page = repository.getConversationsByCustomerPaginated(cust, pageSize = 5)

        assertEquals(20, requests.size)
        assertEquals(emptyList(), page.conversations)
        val token = Json.decodeFromString<Map<String, String>>(page.lastEvaluatedKey!!)
        assertEquals("archived", token[DynamoDBConstants.CONVERSATION_ID_KEY])
    }

    @Test
    fun `the chat listing drops build rows and keeps reading to fill the page`() = runTest {
        val requests = stub(
            read(listOf("chat-1", "build-1", "chat-2"), nextKey = "chat-2"),
            read(listOf("build-2"), nextKey = "build-2"),
            read(listOf("chat-3"), nextKey = "chat-3"),
            buildIds = setOf("build-1", "build-2")
        )

        val page = repository.getConversationsByCustomerPaginated(cust, pageSize = 3)

        assertEquals(listOf("chat-1", "chat-2", "chat-3"), page.conversations.map { it.conversationId })
        assertEquals(listOf(Space.CHAT), page.conversations.map { it.space }.distinct())
        assertEquals(listOf(3, 1, 1), requests.map { it.limit() })
        assertEquals("chat-2", requests[1].exclusiveStartKey()[DynamoDBConstants.CONVERSATION_ID_KEY]?.s())
        assertEquals("build-2", requests[2].exclusiveStartKey()[DynamoDBConstants.CONVERSATION_ID_KEY]?.s())
        val token = Json.decodeFromString<Map<String, String>>(page.lastEvaluatedKey!!)
        assertEquals("chat-3", token[DynamoDBConstants.CONVERSATION_ID_KEY])
    }

    @Test
    fun `a chat listing whose index runs out on build rows ends without a next page`() = runTest {
        stub(
            read(listOf("chat-1", "build-1"), nextKey = "build-1"),
            read(listOf("build-2")),
            buildIds = setOf("build-1", "build-2")
        )

        val page = repository.getConversationsByCustomerPaginated(cust, pageSize = 5)

        assertEquals(listOf("chat-1"), page.conversations.map { it.conversationId })
        assertNull(page.lastEvaluatedKey)
    }

    @Test
    fun `a cursor resumes the chat listing right after the last row it read`() = runTest {
        val requests = stub(read(listOf("chat-4")), buildIds = emptySet())
        val cursor = Json.encodeToString(mapOf(
            DynamoDBConstants.CUSTOMER_ID_KEY to cust,
            DynamoDBConstants.CONVERSATION_ID_KEY to "build-3",
            "updatedAt" to "2026-11-01T00:00:00Z"
        ))

        repository.getConversationsByCustomerPaginated(cust, pageSize = 2, exclusiveStartKey = cursor)

        assertEquals("build-3", requests.single().exclusiveStartKey()[DynamoDBConstants.CONVERSATION_ID_KEY]?.s())
    }

    private fun buildKey(id: String) = key(id) + (DynamoDBConstants.BUILD_CUSTOMER_ID_KEY to s(cust))

    @Test
    fun `the build listing reads the build index by its own key`() = runTest {
        val requests = stub(
            read(listOf("build-1", "build-2"), nextKey = "build-2", key = ::buildKey),
            index = DynamoDBConstants.CONVERSATION_BUILD_UPDATED_GSI_KEY,
            buildIds = setOf("build-1", "build-2")
        )

        val page = repository.getConversationsByCustomerPaginated(cust, pageSize = 2, space = Space.BUILD)

        assertEquals(listOf("build-1", "build-2"), page.conversations.map { it.conversationId })
        assertEquals(listOf(Space.BUILD, Space.BUILD), page.conversations.map { it.space })
        val request = requests.single()
        assertEquals(DynamoDBConstants.BUILD_CUSTOMER_ID_KEY, request.expressionAttributeNames()["#cid"])
        assertEquals(cust, request.expressionAttributeValues()[":cid"]?.s())
        assertEquals(false, request.scanIndexForward())
        val token = Json.decodeFromString<Map<String, String>>(page.lastEvaluatedKey!!)
        assertEquals(cust, token[DynamoDBConstants.BUILD_CUSTOMER_ID_KEY])

        repository.getConversationsByCustomerPaginated(cust, pageSize = 2, exclusiveStartKey = page.lastEvaluatedKey, space = Space.BUILD)
        assertEquals("build-2", requests[1].exclusiveStartKey()[DynamoDBConstants.CONVERSATION_ID_KEY]?.s())
    }

    @Test
    fun `a cursor from the other listing starts the page from the top`() = runTest {
        val requests = stub(
            read(listOf("build-1"), key = ::buildKey),
            index = DynamoDBConstants.CONVERSATION_BUILD_UPDATED_GSI_KEY,
            buildIds = setOf("build-1")
        )
        val chatCursor = Json.encodeToString(mapOf(
            DynamoDBConstants.CUSTOMER_ID_KEY to cust,
            DynamoDBConstants.CONVERSATION_ID_KEY to "chat-1",
            "updatedAt" to "2026-11-01T00:00:00Z"
        ))

        repository.getConversationsByCustomerPaginated(cust, pageSize = 2, exclusiveStartKey = chatCursor, space = Space.BUILD)

        assertEquals(false, requests.single().hasExclusiveStartKey())
    }

    private fun pinnedKey(id: String) = mapOf(
        DynamoDBConstants.CUSTOMER_ID_KEY to s(cust),
        DynamoDBConstants.CONVERSATION_ID_KEY to s(id),
        DynamoDBConstants.PINNED_AT_KEY to s("2026-11-01T00:00:00Z")
    )

    @Test
    fun `pinned drops the other space's rows and keeps filling`() = runTest {
        stub(
            read(listOf("chat-1", "build-1"), nextKey = "build-1", key = ::pinnedKey),
            read(listOf("chat-2"), key = ::pinnedKey),
            index = DynamoDBConstants.CONVERSATION_PINNED_GSI_KEY,
            buildIds = setOf("build-1", "build-2")
        )

        val chat = repository.getPinnedConversationsByCustomer(cust, pageSize = 2)

        assertEquals(listOf("chat-1", "chat-2"), chat.conversations.map { it.conversationId })
        assertNull(chat.lastEvaluatedKey)
    }

    @Test
    fun `build pinned keeps only build rows`() = runTest {
        stub(
            read(listOf("chat-1", "build-1", "chat-2", "build-2"), key = ::pinnedKey),
            index = DynamoDBConstants.CONVERSATION_PINNED_GSI_KEY,
            buildIds = setOf("build-1", "build-2")
        )

        val build = repository.getPinnedConversationsByCustomer(cust, pageSize = 50, space = Space.BUILD)

        assertEquals(listOf("build-1", "build-2"), build.conversations.map { it.conversationId })
        assertEquals(listOf(Space.BUILD, Space.BUILD), build.conversations.map { it.space })
    }
}
