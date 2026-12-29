package com.genflowly.contract

import com.genflowly.DynamoDBConstants.ARCHIVED_AT_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.PINNED_AT_KEY
import com.genflowly.models.Conversation
import com.genflowly.models.Space
import com.genflowly.repository.ConversationRepository
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * One customer's chat and build conversations listed apart through the real
 * indexes on DynamoDB Local: chat through customerIdUpdatedAtIndex (which
 * holds both, the build rows dropped after the batch-get), build through the
 * sparse buildUpdatedAtIndex, pinned through pinnedIndex.
 */
@Tag("contract")
class ConversationSpaceListingContractTest {

    private val ddb = DynamoDbLocal.client
    private val repo = ConversationRepository(ddb, KotlinLogging.logger("ConversationSpaceListingContractTest"), mockk(relaxed = true))

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CONVERSATION_TABLE, MESSAGE_TABLE)
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun set(customerId: String, conversationId: String, attribute: String, value: String) {
        ddb.updateItem {
            it.tableName(CONVERSATION_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to s(customerId), CONVERSATION_ID_KEY to s(conversationId)))
                .updateExpression("SET #a = :v")
                .expressionAttributeNames(mapOf("#a" to attribute))
                .expressionAttributeValues(mapOf(":v" to s(value)))
        }
    }

    /** A conversation created through the repository, last active on day [day] of December. */
    private suspend fun conversation(id: String, space: Space, day: Int, customerId: String = "CU-ada") {
        repo.createConversation(Conversation(conversationId = id, customerId = customerId, client = "REACT_APP", space = space))
        set(customerId, id, "updatedAt", "2026-12-%02dT10:00:00Z".format(day))
    }

    /** Ada's conversations, chat and build interleaved by activity, plus Grace's build one. */
    private suspend fun mixed() {
        conversation("chat-1", Space.CHAT, 1)
        conversation("build-1", Space.BUILD, 2)
        conversation("chat-2", Space.CHAT, 3)
        conversation("build-2", Space.BUILD, 4)
        conversation("build-3", Space.BUILD, 5)
        conversation("chat-3", Space.CHAT, 6)
        conversation("build-grace", Space.BUILD, 7, customerId = "CU-grace")
    }

    @Test
    fun `the chat listing holds the chat conversations and the build listing the build ones`() = runTest {
        mixed()

        val chat = repo.getConversationsByCustomerPaginated("CU-ada", pageSize = 10)
        val build = repo.getConversationsByCustomerPaginated("CU-ada", pageSize = 10, space = Space.BUILD)

        assertEquals(listOf("chat-3", "chat-2", "chat-1"), chat.conversations.map { it.conversationId })
        assertEquals(listOf("build-3", "build-2", "build-1"), build.conversations.map { it.conversationId })
        assertEquals(setOf(Space.CHAT), chat.conversations.map { it.space }.toSet())
        assertEquals(setOf(Space.BUILD), build.conversations.map { it.space }.toSet())
        assertNull(chat.lastEvaluatedKey)
        assertNull(build.lastEvaluatedKey)
    }

    @Test
    fun `small pages of each space follow their cursors through the whole listing`() = runTest {
        mixed()

        for ((space, expected) in listOf(
            Space.CHAT to listOf("chat-3", "chat-2", "chat-1"),
            Space.BUILD to listOf("build-3", "build-2", "build-1"),
        )) {
            val seen = mutableListOf<String>()
            var cursor: String? = null
            var pages = 0
            do {
                val page = repo.getConversationsByCustomerPaginated("CU-ada", pageSize = 2, exclusiveStartKey = cursor, space = space)
                seen += page.conversations.map { it.conversationId }
                cursor = page.lastEvaluatedKey
                pages++
            } while (cursor != null && pages < 10)
            assertEquals(expected, seen, space.wire)
        }
    }

    @Test
    fun `an archived build conversation leaves the build listing`() = runTest {
        mixed()
        set("CU-ada", "build-2", ARCHIVED_AT_KEY, "2026-12-08T00:00:00Z")

        val build = repo.getConversationsByCustomerPaginated("CU-ada", pageSize = 10, space = Space.BUILD)

        assertEquals(listOf("build-3", "build-1"), build.conversations.map { it.conversationId })
    }

    @Test
    fun `pinned lists each space's pinned conversations apart`() = runTest {
        mixed()
        set("CU-ada", "chat-1", PINNED_AT_KEY, "2026-12-10T00:00:00Z")
        set("CU-ada", "build-1", PINNED_AT_KEY, "2026-12-11T00:00:00Z")
        set("CU-ada", "build-3", PINNED_AT_KEY, "2026-12-12T00:00:00Z")

        val chat = repo.getPinnedConversationsByCustomer("CU-ada")
        val build = repo.getPinnedConversationsByCustomer("CU-ada", space = Space.BUILD)

        assertEquals(listOf("chat-1"), chat.conversations.map { it.conversationId })
        assertEquals(listOf("build-3", "build-1"), build.conversations.map { it.conversationId })
        assertEquals(setOf(Space.BUILD), build.conversations.map { it.space }.toSet())
    }

    @Test
    fun `a conversation reads back in its space by id`() = runTest {
        mixed()

        assertEquals(Space.BUILD, repo.getConversationById("build-1", askedBy = "CU1")?.space)
        assertEquals(Space.CHAT, repo.getConversationById("chat-1", askedBy = "CU1")?.space)
        assertEquals(Space.BUILD, repo.getConversationAttributes("build-1", "CU-ada")?.space)
    }
}
