package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.Space
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ConversationRepository
import io.mockk.every
import io.mockk.mockk
import io.mockk.spyk
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.CancellationReason
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException

/**
 * A copied Build chat of many large messages: every copy gets its number, though one transaction holds 4 MB (UA-888).
 * DynamoDB Local doesn't count the rows an update leaves as they are, so [counting] does.
 */
@Tag("contract")
class LargeBuildMessagesContractTest {

    private val logger = KotlinLogging.logger("LargeBuildMessagesContractTest")

    private object Storage : LocalDatabase(storage = listOf("-inMemory"))

    private val ddb = Storage.client
    private var refused = 0

    /** DynamoDB as it counts a transaction: the rows it changes, whole. */
    private fun counting(): DynamoDbClient = spyk(ddb).also { client ->
        every { client.transactWriteItems(any<TransactWriteItemsRequest>()) } answers {
            val request = firstArg<TransactWriteItemsRequest>()
            val bytes = request.transactItems().mapNotNull { it.update() }.filter { it.tableName() == MESSAGE_TABLE }
                .sumOf { row -> ddb.getItem(GetItemRequest.builder().tableName(MESSAGE_TABLE).key(row.key()).build()).item()["text"]?.s().orEmpty().length }
            if (bytes > 4 * 1024 * 1024) {
                refused++
                throw TransactionCanceledException.builder().message("cancelled").cancellationReasons(CancellationReason.builder().code("ValidationError").build()).build()
            }
            ddb.transactWriteItems(request)
        }
    }

    @BeforeTest
    fun setUp() = Storage.recreate(CONVERSATION_TABLE, MESSAGE_TABLE, CUSTOMER_PREFERENCES_TABLE)

    private fun numbers(ids: List<String>) = ids.map { id ->
        ddb.getItem {
            it.tableName(MESSAGE_TABLE).key(mapOf("conversationId" to AttributeValue.fromS("build"), "messageId" to AttributeValue.fromS(id))).projectionExpression("syncSeq")
        }.item()["syncSeq"]?.n()?.toLong()
    }

    private fun recorded(client: DynamoDbClient, size: Int): List<Long?> = runBlocking {
        val conversations = ConversationRepository(client, logger, mockk(relaxed = true), BuildSyncSequenceRepository(client, logger))
        conversations.createConversation(Conversation(conversationId = "build", customerId = "CU-ada", client = "MAC_APP", space = Space.BUILD))
        val copies = List(98) { Message("m-$it", "build", "x".repeat(size), client = "MAC_APP", systemPrompt = "", aiConfig = emptyList(), previousMessageId = "", customerId = "CU-ada", role = "user") }
        conversations.createCopies("CU-ada", copies)
        conversations.recordBuildMessages("CU-ada", "build", copies.map { it.messageId })
        // The request waits for the numbers only so long; they are taken without it then.
        val ids = copies.map { it.messageId }
        withTimeoutOrNull(60.seconds) { while (numbers(ids).any { it == null }) delay(500) }
        numbers(ids)
    }

    @Test
    fun `every large message is numbered`() {
        val numbers = recorded(counting(), 380_000)
        assertTrue(numbers.all { it != null }, "$numbers")
        assertTrue(refused > 0)
        assertEquals(numbers.sortedBy { it }, numbers, "in the chat's order")
    }

    @Test
    fun `small ones still take one number together`() = assertEquals(1, recorded(counting(), 10).toSet().size)
}
