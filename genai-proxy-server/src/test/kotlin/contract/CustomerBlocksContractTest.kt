package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.repository.CustomerBlock
import com.genflowly.repository.CustomerBlockRepository
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals

/** F-50 (UA-693) on DynamoDB Local: a block made from an item keeps the item, and no username, through a read. */
@Tag("contract")
class CustomerBlocksContractTest {
    private val blocks = CustomerBlockRepository(DynamoDbLocal.client, KotlinLogging.logger("CustomerBlocksContractTest"))

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_BLOCKS_TABLE)
    }

    @Test
    fun `a block made from an item reads back with the item and without a username`() = runTest {
        val byItem = CustomerBlock("CU-A", "CU-B", null, "Mara", "2026-12-25T10:00:00Z", "CONVERSATION", "conv-1")
        val byId = CustomerBlock("CU-A", "CU-C", "cara", "Cara", "2026-12-25T11:00:00Z")
        blocks.block(byItem)
        blocks.block(byId)

        assertEquals(setOf(byItem, byId), blocks.blocksBy("CU-A").toSet())
    }
}
