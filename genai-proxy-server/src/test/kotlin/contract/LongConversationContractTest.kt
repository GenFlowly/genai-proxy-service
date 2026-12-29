package com.genflowly.contract

import kotlinx.coroutines.flow.toList
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.repository.ConversationRepository
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationService
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * A conversation whose messages are more than one Query answers (1 MB) on
 * DynamoDB Local: it reads back whole, and the next message is numbered past
 * its newest one (UA-794).
 */
@Tag("contract")
class LongConversationContractTest {

    private val ddb = DynamoDbLocal.client
    private val conversations = ConversationRepository(ddb, KotlinLogging.logger("LongConversationContractTest"), mockk(relaxed = true))
    private val service = ConversationService(
        conversations, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        ContentFilter(emptyList())
    )

    private val conv = "conv-long"
    private val customer = "CU-ada"

    /** Ids sort as the sequence does, so the newest messages are on the last page. */
    private fun id(sequence: Int) = "m%02d".format(sequence)

    private fun message(sequence: Int, text: String, id: String = id(sequence), previous: String? = null) = Message(
        messageId = id, conversationId = conv, text = text, client = "REACT_APP",
        role = if (sequence % 2 == 0) "user" else "assistant", customerId = customer, sequence = sequence,
        systemPrompt = "", aiConfig = emptyList(), previousMessageId = previous
    )

    private fun textOf(sequence: Int) = "$sequence:" + "x".repeat(200_000)

    @BeforeTest
    fun setUp() = runTest {
        DynamoDbLocal.recreate(CONVERSATION_TABLE, MESSAGE_TABLE)
        conversations.createConversation(Conversation(conversationId = conv, customerId = customer, client = "REACT_APP"))
        // A copy counts no usage: the mock that would count it keeps every message it is given.
        (MESSAGES - 1 downTo 0).forEach { conversations.createMessage(message(it, textOf(it)), preserveCreatedAt = true) }

        val firstPage = ddb.query(
            QueryRequest.builder().tableName(MESSAGE_TABLE).keyConditionExpression("conversationId = :c")
                .expressionAttributeValues(mapOf(":c" to AttributeValue.builder().s(conv).build())).build()
        )
        assertTrue(firstPage.hasLastEvaluatedKey() && firstPage.count() < MESSAGES, "the messages must not fit one page")
    }

    @Test
    fun `every message comes back, in order`() = runTest {
        val messages = conversations.messagesToOpen(conv).toList()

        assertEquals((0 until MESSAGES).map { id(it) to it }, messages.map { it.messageId to it.sequence })
        assertEquals((0 until MESSAGES).map(::textOf), messages.map { it.text })
        assertEquals(id(MESSAGES - 1), service.getLatestMessageId(conv, customer))
    }

    @Test
    fun `a message that answers an early one is numbered after the newest`() = runTest {
        service.addMessageInConversation(message(0, "again", id = "regenerated", previous = id(0)))

        assertEquals(MESSAGES, conversations.getMessage(conv, "regenerated")?.sequence)
    }

    private companion object {
        /** 200 KB each: 2.4 MB, three pages. */
        const val MESSAGES = 12
    }
}
