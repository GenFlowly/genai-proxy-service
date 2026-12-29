package com.genflowly.repository

import io.mockk.every
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsResponse

/** Lets this mocked client store messages; the list fills with the rows [ConversationRepository.createMessage] writes. */
fun DynamoDbClient.storesMessages(): List<Map<String, AttributeValue>> {
    val rows = mutableListOf<Map<String, AttributeValue>>()
    every { transactWriteItems(any<TransactWriteItemsRequest>()) } answers {
        firstArg<TransactWriteItemsRequest>().transactItems().mapNotNullTo(rows) { it.put()?.item() }
        TransactWriteItemsResponse.builder().build()
    }
    return rows
}
