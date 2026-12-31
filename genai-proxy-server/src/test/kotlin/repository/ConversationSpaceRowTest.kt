package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.models.Conversation
import com.genflowly.models.Space
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * A build Conversation row carries `space` and `buildCustomerId` (the key of
 * the sparse buildUpdatedAtIndex); a chat row carries neither, so it never
 * enters that index. A fork's row follows the same rule.
 */
class ConversationSpaceRowTest {

    private val ddb = mockk<DynamoDbClient>()
    private val repository = ConversationRepository(ddb, mockk<KLogger>(relaxed = true), mockk(relaxed = true))

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    private fun capturePut(): io.mockk.CapturingSlot<PutItemRequest> {
        val put = slot<PutItemRequest>()
        every { ddb.putItem(capture(put)) } returns PutItemResponse.builder().build()
        return put
    }

    @Test
    fun `a build conversation is stored with its space and the build index key`() = runTest {
        val put = capturePut()

        repository.createConversation(Conversation(customerId = "CU1", client = "REACT_APP", space = Space.BUILD))

        assertEquals("build", put.captured.item()[DynamoDBConstants.SPACE_KEY]?.s())
        assertEquals("CU1", put.captured.item()[DynamoDBConstants.BUILD_CUSTOMER_ID_KEY]?.s())
    }

    @Test
    fun `a chat conversation is stored with neither`() = runTest {
        val put = capturePut()

        repository.createConversation(Conversation(customerId = "CU1", client = "REACT_APP"))

        assertNull(put.captured.item()[DynamoDBConstants.SPACE_KEY])
        assertNull(put.captured.item()[DynamoDBConstants.BUILD_CUSTOMER_ID_KEY])
    }

    @Test
    fun `a fork's row carries its space under the forker`() = runTest {
        val put = capturePut()

        repository.createForkedConversation(
            Conversation(customerId = "CU-forker", client = "REACT_APP", space = Space.BUILD),
            title = "Forked x", pinnedAt = null, parentConversationId = "conv-src", newest = listOf("m1", "m2")
        )
        assertEquals(setOf("m1", "m2"), put.captured.item().getValue("recentMessages").ss().map { it.substringAfter('\u001f') }.toSet())
        assertEquals("build", put.captured.item()[DynamoDBConstants.SPACE_KEY]?.s())
        assertEquals("CU-forker", put.captured.item()[DynamoDBConstants.BUILD_CUSTOMER_ID_KEY]?.s())

        repository.createForkedConversation(
            Conversation(customerId = "CU-forker", client = "REACT_APP"),
            title = "Forked y", pinnedAt = null, parentConversationId = "conv-src", newest = emptyList()
        )
        assertNull(put.captured.item()["recentMessages"])
        assertNull(put.captured.item()[DynamoDBConstants.SPACE_KEY])
        assertNull(put.captured.item()[DynamoDBConstants.BUILD_CUSTOMER_ID_KEY])
    }

    @Test
    fun `the lookup by id reads the row's space`() = runTest {
        every { ddb.query(any<QueryRequest>()) } answers {
            val id = firstArg<QueryRequest>().expressionAttributeValues()[":cid"]!!.s()
            val item = mutableMapOf(
                DynamoDBConstants.CUSTOMER_ID_KEY to s("CU1"),
                DynamoDBConstants.CONVERSATION_ID_KEY to s(id),
                "client" to s("REACT_APP")
            )
            if (id == "conv-build") item[DynamoDBConstants.SPACE_KEY] = s("build")
            QueryResponse.builder().items(item).build()
        }

        assertEquals(Space.BUILD, repository.getConversationById("conv-build", askedBy = "CU1")?.space)
        assertEquals(Space.CHAT, repository.getConversationById("conv-chat", askedBy = "CU1")?.space)
    }
}
