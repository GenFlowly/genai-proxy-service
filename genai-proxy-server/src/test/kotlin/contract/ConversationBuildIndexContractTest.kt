package com.genflowly.contract

import com.genflowly.DynamoDBConstants.ARCHIVED_AT_KEY
import com.genflowly.DynamoDBConstants.BUILD_CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_BUILD_UPDATED_GSI_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_CUSTOMER_UPDATED_GSI_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.SPACE_KEY
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Conversation's sparse buildUpdatedAtIndex (PK buildCustomerId, SK updatedAt)
 * on DynamoDB Local: only rows that carry buildCustomerId are in it, newest
 * activity first, with the same projection as customerIdUpdatedAtIndex.
 */
@Tag("contract")
class ConversationBuildIndexContractTest {

    private val ddb = DynamoDbLocal.client

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CONVERSATION_TABLE)
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun put(customerId: String, conversationId: String, updatedAt: String, build: Boolean) {
        val item = mutableMapOf(
            CUSTOMER_ID_KEY to s(customerId),
            CONVERSATION_ID_KEY to s(conversationId),
            "client" to s("REACT_APP"),
            "title" to s("Title of $conversationId"),
            "createdAt" to s("2026-12-01T00:00:00Z"),
            "updatedAt" to s(updatedAt),
        )
        if (build) {
            item[SPACE_KEY] = s("build")
            item[BUILD_CUSTOMER_ID_KEY] = s(customerId)
        }
        ddb.putItem { it.tableName(CONVERSATION_TABLE).item(item) }
    }

    private fun queryBuild(customerId: String) = ddb.query {
        it.tableName(CONVERSATION_TABLE)
            .indexName(CONVERSATION_BUILD_UPDATED_GSI_KEY)
            .keyConditionExpression("#b = :b")
            .expressionAttributeNames(mapOf("#b" to BUILD_CUSTOMER_ID_KEY))
            .expressionAttributeValues(mapOf(":b" to s(customerId)))
            .scanIndexForward(false)
    }.items()

    @Test
    fun `the index lists only the customer's build rows, newest activity first`() {
        put("CU-ada", "chat-1", "2026-12-20T10:00:00Z", build = false)
        put("CU-ada", "build-old", "2026-12-18T10:00:00Z", build = true)
        put("CU-ada", "build-new", "2026-12-21T10:00:00Z", build = true)
        put("CU-ada", "chat-2", "2026-12-21T11:00:00Z", build = false)
        put("CU-grace", "build-grace", "2026-12-21T12:00:00Z", build = true)

        assertEquals(listOf("build-new", "build-old"), queryBuild("CU-ada").map { it[CONVERSATION_ID_KEY]?.s() })
        assertEquals(listOf("build-grace"), queryBuild("CU-grace").map { it[CONVERSATION_ID_KEY]?.s() })
        assertEquals(emptyList(), queryBuild("CU-nobody"))
    }

    @Test
    fun `the customer listing index still holds chat and build rows alike`() {
        put("CU-ada", "chat-1", "2026-12-20T10:00:00Z", build = false)
        put("CU-ada", "build-1", "2026-12-21T10:00:00Z", build = true)

        val ids = ddb.query {
            it.tableName(CONVERSATION_TABLE)
                .indexName(CONVERSATION_CUSTOMER_UPDATED_GSI_KEY)
                .keyConditionExpression("#c = :c")
                .expressionAttributeNames(mapOf("#c" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":c" to s("CU-ada")))
                .scanIndexForward(false)
        }.items().map { it[CONVERSATION_ID_KEY]?.s() }

        assertEquals(listOf("build-1", "chat-1"), ids)
    }

    @Test
    fun `the index projects the listing attributes and the keys`() {
        put("CU-ada", "build-1", "2026-12-21T10:00:00Z", build = true)
        ddb.updateItem {
            it.tableName(CONVERSATION_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to s("CU-ada"), CONVERSATION_ID_KEY to s("build-1")))
                .updateExpression("SET #aa = :now")
                .expressionAttributeNames(mapOf("#aa" to ARCHIVED_AT_KEY))
                .expressionAttributeValues(mapOf(":now" to s("2026-12-21T12:00:00Z")))
        }

        val item = queryBuild("CU-ada").single()

        assertEquals(
            setOf(BUILD_CUSTOMER_ID_KEY, "updatedAt", CUSTOMER_ID_KEY, CONVERSATION_ID_KEY, "title", "createdAt", ARCHIVED_AT_KEY),
            item.keys
        )
    }
}
