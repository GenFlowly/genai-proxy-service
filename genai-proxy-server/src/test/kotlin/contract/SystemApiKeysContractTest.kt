package com.genflowly.contract

import com.genflowly.DynamoDBConstants.SYSTEM_API_KEYS_KIND_INDEX
import com.genflowly.DynamoDBConstants.SYSTEM_API_KEYS_TABLE
import com.genflowly.DynamoDBConstants.SYSTEM_API_KEY_USAGE_TABLE
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The key schemas of SystemApiKeys (kindIndex) and SystemApiKeyUsage on
 * DynamoDB Local, with raw queries in the shape the key pool and the per-key
 * usage reads use.
 */
@Tag("contract")
class SystemApiKeysContractTest {

    private val ddb = DynamoDbLocal.client

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(SYSTEM_API_KEYS_TABLE, SYSTEM_API_KEY_USAGE_TABLE)
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Number) = AttributeValue.builder().n(value.toString()).build()

    private fun putKey(keyId: String, kind: String, vendor: String, status: String) {
        ddb.putItem {
            it.tableName(SYSTEM_API_KEYS_TABLE).item(
                mapOf(
                    "keyId" to s(keyId),
                    "kind" to s(kind),
                    "kindSort" to s("$vendor#$status#$keyId"),
                    "aiVendor" to s(vendor),
                    "status" to s(status),
                    "keyLast4" to s(keyId.takeLast(4)),
                )
            )
        }
    }

    private fun queryKind(kind: String, sortPrefix: String? = null): List<Map<String, AttributeValue>> =
        ddb.query {
            val condition = if (sortPrefix == null) "kind = :kind" else "kind = :kind AND begins_with(kindSort, :prefix)"
            it.tableName(SYSTEM_API_KEYS_TABLE)
                .indexName(SYSTEM_API_KEYS_KIND_INDEX)
                .keyConditionExpression(condition)
                .expressionAttributeValues(
                    buildMap {
                        put(":kind", s(kind))
                        sortPrefix?.let { prefix -> put(":prefix", s(prefix)) }
                    }
                )
        }.items()

    @Test
    fun `one query per kind loads that kind's keys sorted by vendor, status and id`() {
        putKey("key-0003", "LLM", "openai", "STANDBY")
        putKey("key-0001", "LLM", "openai", "ACTIVE")
        putKey("key-0002", "LLM", "anthropic", "ACTIVE")
        putKey("key-0004", "EMBEDDING", "voyage", "ACTIVE")

        val llm = queryKind("LLM")

        assertEquals(listOf("key-0002", "key-0001", "key-0003"), llm.map { it.getValue("keyId").s() })
        assertEquals("0001", llm[1].getValue("keyLast4").s())
        assertEquals(listOf("key-0004"), queryKind("EMBEDDING").map { it.getValue("keyId").s() })
    }

    @Test
    fun `a vendor and status prefix narrows the kind`() {
        putKey("key-0001", "LLM", "openai", "ACTIVE")
        putKey("key-0002", "LLM", "openai", "RETIRING")
        putKey("key-0003", "LLM", "openaix", "ACTIVE")

        assertEquals(listOf("key-0001"), queryKind("LLM", "openai#ACTIVE#").map { it.getValue("keyId").s() })
        assertEquals(listOf("key-0001", "key-0002"), queryKind("LLM", "openai#").map { it.getValue("keyId").s() })
    }

    @Test
    fun `a key's usage window is one query across a month boundary`() {
        listOf("2026-01-30", "2026-01-31", "2026-02-01", "2026-02-02").forEach { day ->
            repeat(2) { addUsage("key-0001", day, costUsd = 0.5) }
        }
        addUsage("key-0002", "2026-02-01", costUsd = 9.0)

        val rows = ddb.query {
            it.tableName(SYSTEM_API_KEY_USAGE_TABLE)
                .keyConditionExpression("keyId = :key AND usageDate BETWEEN :from AND :to")
                .expressionAttributeValues(mapOf(":key" to s("key-0001"), ":from" to s("2026-01-31"), ":to" to s("2026-02-01~")))
        }.items()

        assertEquals(listOf("2026-01-31", "2026-02-01"), rows.map { it.getValue("usageDate").s() })
        rows.forEach {
            assertEquals(1.0, it.getValue("costUsd").n().toDouble())
            assertEquals("2", it.getValue("requestCount").n())
        }
    }

    private fun addUsage(keyId: String, day: String, costUsd: Double) {
        ddb.updateItem {
            it.tableName(SYSTEM_API_KEY_USAGE_TABLE)
                .key(mapOf("keyId" to s(keyId), "usageDate" to s(day)))
                .updateExpression("ADD costUsd :cost, requestCount :one")
                .expressionAttributeValues(mapOf(":cost" to n(costUsd), ":one" to n(1)))
        }
    }
}
