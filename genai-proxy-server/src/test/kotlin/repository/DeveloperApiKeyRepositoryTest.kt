package com.genflowly.repository

import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** A developer key's row holds its hash and what the list shows, never the key in any form (UA-705). */
class DeveloperApiKeyRepositoryTest {

    private val client = mockk<DynamoDbClient>()
    private val repository = DeveloperApiKeyRepository(client, KotlinLogging.logger {})

    @Test
    fun `a new key's row has its hash, expiry and display fields, and no key or ciphertext`() = runTest {
        val put = slot<PutItemRequest>()
        every { client.putItem(capture(put)) } returns PutItemResponse.builder().build()

        repository.saveDeveloperApiKey("hash-1", "K1", "CU-1", "CI", "gfy_abcdefgh", "2027-01-24T10:00:00Z")

        val item = put.captured.item()
        assertFalse("encryptedKey" in item)
        assertEquals(
            setOf("keyHash", "keyId", "customerId", "name", "prefix", "expiresAt", "revoked", "createdAt", "updatedAt"),
            item.keys,
        )
        assertEquals("2027-01-24T10:00:00Z", item.getValue("expiresAt").s())
    }

    @Test
    fun `an expiry is given only to a key that has none`() = runTest {
        val update = slot<UpdateItemRequest>()
        every { client.updateItem(capture(update)) } returns UpdateItemResponse.builder().build()
        assertTrue(repository.setExpiryIfAbsent("hash-1", "2027-01-24T10:00:00Z"))
        assertTrue("attribute_not_exists(#expiresAt)" in update.captured.conditionExpression())

        every { client.updateItem(any<UpdateItemRequest>()) } throws ConditionalCheckFailedException.builder().message("x").build()
        assertFalse(repository.setExpiryIfAbsent("hash-1", "2027-01-24T10:00:00Z"))
    }
}
