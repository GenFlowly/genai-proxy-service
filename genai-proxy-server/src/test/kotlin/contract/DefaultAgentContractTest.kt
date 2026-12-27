package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.repository.GraphRepository
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * An account's default agent on DynamoDB Local, however many agents, deleted
 * ones included, are older than it (UA-795). DynamoDB Local counts a page's
 * 1 MB after the filter and DynamoDB before it, so a page the filter empties
 * is covered by QueryPagingTest instead.
 */
@Tag("contract")
class DefaultAgentContractTest {

    private val ddb = DynamoDbLocal.client
    private val graphs = GraphRepository(ddb, KotlinLogging.logger("DefaultAgentContractTest"))

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(CUSTOMER_GRAPHS_TABLE)

    /** An agent made on second [second]: the index sorts by createdAt. */
    private suspend fun agent(id: String, second: Int, isDefault: Boolean, customerId: String = "CU-ada") {
        graphs.createCustomerGraph(customerId, id, "Agent $id", isDefault, emptyList(), "[]", entryPoint = "start")
        ddb.updateItem {
            it.tableName(CUSTOMER_GRAPHS_TABLE)
                .key(mapOf("graphId" to AttributeValue.fromS(id), "version" to AttributeValue.fromN("0")))
                .updateExpression("SET createdAt = :at")
                .expressionAttributeValues(mapOf(":at" to AttributeValue.fromS("2026-12-01T00:00:%02dZ".format(second))))
        }
    }

    @Test
    fun `the default is found behind more than 20 others, a deleted default among them`() = runTest {
        (1..24).forEach { agent("GRP-$it", second = it, isDefault = it == 1) }
        graphs.deleteCustomerGraph("GRP-1")
        agent("GRP-default", second = 30, isDefault = true)
        agent("GRP-grace", second = 0, isDefault = true, customerId = "CU-grace")

        assertEquals("GRP-default", graphs.getDefaultCustomerGraph("CU-ada")?.get("graphId")?.s())
    }

    @Test
    fun `an account without a default has none, whatever another account has`() = runTest {
        (1..24).forEach { agent("GRP-$it", second = it, isDefault = false) }
        agent("GRP-grace", second = 0, isDefault = true, customerId = "CU-grace")

        assertNull(graphs.getDefaultCustomerGraph("CU-ada"))
    }
}
