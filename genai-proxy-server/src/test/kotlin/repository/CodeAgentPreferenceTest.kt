package com.genflowly.repository

import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The Build page's preferred Code agent is kept like the preferred agent: set, cleared by a blank, read back. */
class CodeAgentPreferenceTest {

    private val ddb = mockk<DynamoDbClient>()
    private val repo = CustomerProfileRepository(ddb, KotlinLogging.logger("CodeAgentPreferenceTest"))

    @Test
    fun `a Code agent is saved, a blank clears it, and null leaves it`() = runTest {
        val update = slot<UpdateItemRequest>()
        every { ddb.updateItem(capture(update)) } returns UpdateItemResponse.builder().build()

        repo.savePreferences("CU1", preferredModels = null, otherPreferences = null, preferredCodeAgentId = "GR-code")
        assertTrue(update.captured.updateExpression().contains("#preferredCodeAgentId = :preferredCodeAgentId"))
        assertEquals("GR-code", update.captured.expressionAttributeValues().getValue(":preferredCodeAgentId").s())

        repo.savePreferences("CU1", preferredModels = null, otherPreferences = null, preferredCodeAgentId = " ")
        assertTrue(update.captured.updateExpression().contains("REMOVE #preferredCodeAgentId"))

        repo.savePreferences("CU1", preferredModels = null, otherPreferences = null, preferredAgentId = "GR-chat")
        assertFalse(update.captured.updateExpression().contains("preferredCodeAgentId"))
        assertEquals("GR-chat", update.captured.expressionAttributeValues().getValue(":preferredAgentId").s())
    }

    @Test
    fun `both preferred agents are read back, and unset reads as null`() = runTest {
        every { ddb.getItem(any<GetItemRequest>()) } returnsMany listOf(
            GetItemResponse.builder().item(mapOf(
                "preferredAgentId" to AttributeValue.builder().s("GR-chat").build(),
                "preferredCodeAgentId" to AttributeValue.builder().s("GR-code").build(),
            )).build(),
            GetItemResponse.builder().item(mapOf("indexChats" to AttributeValue.builder().bool(true).build())).build(),
        )

        val saved = repo.getAIConfigPreferences("CU1")
        assertEquals("GR-chat", saved?.preferredAgentId)
        assertEquals("GR-code", saved?.preferredCodeAgentId)
        assertNull(repo.getAIConfigPreferences("CU1")?.preferredCodeAgentId)
    }
}
