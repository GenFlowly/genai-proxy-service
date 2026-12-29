package com.genflowly.contract

import com.genflowly.DynamoDBConstants
import com.genflowly.models.ShareRole
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.ShareRow
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * F-06 (UA-684) on DynamoDB Local: share rows come back with who added them,
 * keyed by the item and whom it is shared with, and a conversation share row
 * that says OWNER reads as EDIT everywhere a role is read.
 */
@Tag("contract")
class ShareRepositoryContractTest {
    private val ddb = DynamoDbLocal.client
    private val shares = ShareRepository(ddb, KotlinLogging.logger("ShareRepositoryContractTest"))

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE, DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE)
    }

    private fun storeRaw(table: String, idKey: String, id: String, with: String, role: String, by: String?) {
        ddb.putItem {
            it.tableName(table).item(buildMap {
                put(DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY, AttributeValue.builder().s(with).build())
                put(idKey, AttributeValue.builder().s(id).build())
                put(DynamoDBConstants.ENTITY_ROLE_KEY, AttributeValue.builder().s(role).build())
                by?.let { put(DynamoDBConstants.SHARED_BY_CUSTOMER_ID_KEY, AttributeValue.builder().s(it).build()) }
            })
        }
    }

    @Test
    fun `a conversation share stored as OWNER reads as EDIT`() = runTest {
        storeRaw(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE, DynamoDBConstants.CONVERSATION_ID_KEY, "conv-1", "CU-B", "OWNER", "CU-B")

        assertEquals(ShareRole.EDIT, shares.getConversationShare("conv-1", "CU-B"))
        assertEquals(ShareRow("CU-B", ShareRole.EDIT, "CU-B"), shares.getConversationShareRow("conv-1", "CU-B"))
        assertEquals(listOf("CU-B" to ShareRole.EDIT), shares.getSharesForConversation("conv-1"))
        assertEquals(listOf("conv-1" to ShareRole.EDIT), shares.getSharedConversationIdsForCustomer("CU-B"))
    }

    @Test
    fun `share rows carry who added them, and another customer has none`() = runTest {
        shares.shareConversationWithCustomer("conv-1", "CU-B", "CU-A", ShareRole.VIEW)
        shares.shareConversationWithCustomer("conv-1", "PUBLIC", "CU-A", ShareRole.EDIT)
        storeRaw(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE, DynamoDBConstants.CONVERSATION_ID_KEY, "conv-1", "CU-C", "VIEW", null)
        shares.shareEntityWithCustomer("INS-1", "CU-B", "CU-A", ShareRole.EDIT)

        assertEquals(ShareRow("CU-B", ShareRole.VIEW, "CU-A"), shares.getConversationShareRow("conv-1", "CU-B"))
        assertNull(shares.getConversationShareRow("conv-1", "CU-D"))
        assertNull(shares.getConversationShareRow("conv-2", "CU-B"))
        assertEquals(
            setOf(ShareRow("CU-B", ShareRole.VIEW, "CU-A"), ShareRow("PUBLIC", ShareRole.EDIT, "CU-A"), ShareRow("CU-C", ShareRole.VIEW, null)),
            shares.getShareRowsForConversation("conv-1").toSet()
        )
        assertEquals(listOf(ShareRow("CU-B", ShareRole.EDIT, "CU-A")), shares.getShareRowsForEntity("INS-1"))
        assertEquals(emptyList(), shares.getShareRowsForEntity("INS-2"))
    }

    @Test
    fun `an entity share is only found for whom it was shared with, and gone once it ends`() = runTest {
        shares.shareEntityWithCustomer("INS-1", "CU-B", "CU-A", ShareRole.EDIT)
        shares.shareEntityWithCustomer("INS-1", "PUBLIC", "CU-A", ShareRole.VIEW)

        assertEquals(ShareRole.EDIT, shares.getEntityShare("INS-1", "CU-B"))
        assertEquals(ShareRole.VIEW, shares.getEntityShare("INS-1", "PUBLIC"))
        assertNull(shares.getEntityShare("INS-1", "CU-D"))
        assertNull(shares.getEntityShare("INS-2", "CU-B"))
        assertFalse(shares.unshareEntityWithCustomer("INS-1", "CU-D"))
        assertFalse(shares.unshareEntityWithCustomer("INS-2", "CU-B"))
        assertTrue(shares.unshareEntityWithCustomer("INS-1", "CU-B"))
        assertFalse(shares.unshareEntityWithCustomer("INS-1", "CU-B"))
        assertNull(shares.getEntityShare("INS-1", "CU-B"))
    }
}
