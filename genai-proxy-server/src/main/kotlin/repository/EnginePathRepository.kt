package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest

/**
 * The per-account engine-path setting (UA-583): the `enginePath` BOOL on the
 * customer's own CustomerPreferences item (PK customerId). True sends the
 * account's turns to the engine, false keeps them on the Kotlin path whatever
 * the env settings say, absent leaves it to them. Set by hand for now:
 *
 *   aws dynamodb update-item --table-name CustomerPreferences \
 *     --key '{"customerId":{"S":"<id>"}}' \
 *     --update-expression 'SET enginePath = :on' --expression-attribute-values '{":on":{"BOOL":true}}'
 */
class EnginePathRepository(private val dynamoDbClient: DynamoDbClient) {

    suspend fun accountSetting(customerId: String): Boolean? = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                .projectionExpression("#e")
                .expressionAttributeNames(mapOf("#e" to ENGINE_PATH_KEY))
                .build()
        ).item()?.get(ENGINE_PATH_KEY)?.bool()
    }

    companion object {
        const val ENGINE_PATH_KEY = "enginePath"
    }
}
