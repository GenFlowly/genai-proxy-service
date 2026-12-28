package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_USAGE_TABLE
import com.genflowly.repository.DynamoDbRetries
import com.genflowly.repository.UsageSyncRepository
import java.io.InputStream
import java.util.Optional
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.core.interceptor.Context
import software.amazon.awssdk.core.interceptor.ExecutionAttributes
import software.amazon.awssdk.core.interceptor.ExecutionInterceptor
import software.amazon.awssdk.http.SdkHttpResponse
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem

/** A transaction the client repeats counts once, also when the first try was made and only its answer says it wasn't. */
@Tag("contract")
class RepeatedTransactionContractTest {

    /** Makes the first transaction and answers that its table was busy; keeps every transaction's client token. */
    private class FirstAnswerWrong : ExecutionInterceptor {
        val tokens = mutableListOf<String?>()
        private var wrong = false

        override fun beforeTransmission(context: Context.BeforeTransmission, attributes: ExecutionAttributes) {
            if (context.httpRequest().firstMatchingHeader("X-Amz-Target").orElse("").endsWith("TransactWriteItems")) {
                val body = context.requestBody().get().contentStreamProvider().newStream().use { it.readBytes().decodeToString() }
                tokens += Json.parseToJsonElement(body).jsonObject["ClientRequestToken"]?.jsonPrimitive?.content
                wrong = tokens.size == 1
            }
        }

        override fun modifyHttpResponse(context: Context.ModifyHttpResponse, attributes: ExecutionAttributes): SdkHttpResponse =
            if (wrong) SdkHttpResponse.builder().statusCode(400).putHeader("Content-Type", "application/x-amz-json-1.0").build() else context.httpResponse()

        override fun modifyHttpResponseContent(context: Context.ModifyHttpResponse, attributes: ExecutionAttributes): Optional<InputStream> {
            if (!wrong) return context.responseBody()
            context.responseBody().ifPresent { it.use(InputStream::readBytes) }
            return Optional.of(CANCELLED.byteInputStream())
        }
    }

    private val answers = FirstAnswerWrong()
    private val client = DynamoDbLocal.clientWith { it.retryPolicy(DynamoDbRetries.policy()).addExecutionInterceptor(answers) }

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(CUSTOMER_USAGE_TABLE, CUSTOMER_PREFERENCES_TABLE)

    private fun counted(name: String): String? = DynamoDbLocal.client.scan { it.tableName(CUSTOMER_USAGE_TABLE).consistentRead(true) }.items().single()[name]?.n()

    private fun assertRepeatedWithItsToken() {
        assertEquals(2, answers.tokens.size)
        assertEquals(assertNotNull(answers.tokens[0]), answers.tokens[1])
    }

    @Test
    fun `an addition is counted once`() {
        client.transactWriteItems {
            it.transactItems(TransactWriteItem.builder().update { row ->
                row.tableName(CUSTOMER_USAGE_TABLE)
                    .key(mapOf("customerId" to AttributeValue.fromS("CU1"), "usageDate" to AttributeValue.fromS("2026-12-28#llm#OPENAI#m")))
                    .updateExpression("ADD requestCount :one").expressionAttributeValues(mapOf(":one" to AttributeValue.fromN("1")))
            }.build())
        }
        assertRepeatedWithItsToken()
        assertEquals("1", counted("requestCount"))
    }

    @Test
    fun `the usage a Mac sends is counted once and taken as added`() = runBlocking {
        assertTrue(UsageSyncRepository(client).add("CU1", "mac-1", 1, "2026-12-28#llm#OPENAI#m", mapOf("inputTokens" to 7.toBigDecimal())))
        assertRepeatedWithItsToken()
        assertEquals("7", counted("inputTokens"))
    }

    private companion object {
        const val CANCELLED = """{"__type":"com.amazonaws.dynamodb.v20120810#TransactionCanceledException","Message":"cancelled",""" +
            """"CancellationReasons":[{"Code":"ThrottlingError"},{"Code":"None"}]}"""
    }
}
