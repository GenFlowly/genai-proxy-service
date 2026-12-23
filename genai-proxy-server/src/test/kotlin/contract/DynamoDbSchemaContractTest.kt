package com.genflowly.contract

import com.genflowly.DynamoDBConstants
import org.junit.jupiter.api.Tag
import java.lang.reflect.Modifier
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The exported CDK schema is valid DynamoDB and agrees with the names the
 * proxy uses: every table creates on DynamoDB Local with its keys and
 * indexes, and every table or index constant names something the stack has.
 */
@Tag("contract")
class DynamoDbSchemaContractTest {

    private val constants: Map<String, String> = DynamoDBConstants::class.java.declaredFields
        .filter { Modifier.isStatic(it.modifiers) && it.type == String::class.java }
        .associate { it.name to it.get(null) as String }

    @Test
    fun `every CDK table creates on DynamoDB Local with its keys and indexes`() {
        val names = DynamoDbLocal.schema.keys.toTypedArray()
        DynamoDbLocal.recreate(*names)

        names.forEach { name ->
            val described = DynamoDbLocal.client.describeTable { it.tableName(name) }.table()
            val expected = DynamoDbLocal.schema.getValue(name)
            assertEquals(expected.keySchema.map { it.attributeName }, described.keySchema().map { it.attributeName() }, name)
            assertEquals(
                expected.globalSecondaryIndexes.map { it.indexName }.toSet(),
                described.globalSecondaryIndexes().map { it.indexName() }.toSet(),
                name
            )
        }
    }

    @Test
    fun `every table constant names a CDK table`() {
        val tables = constants.filterKeys { it.endsWith("_TABLE") }
        assertTrue(tables.isNotEmpty())
        val missing = tables.filterValues { it !in DynamoDbLocal.schema }
        assertEquals(emptyMap(), missing, "table constants with no table in ddb-schema.json")
    }

    @Test
    fun `every index constant names a CDK index`() {
        val indexNames = DynamoDbLocal.schema.values.flatMap { table -> table.globalSecondaryIndexes.map { it.indexName } }.toSet()
        val indexes = constants.filterKeys { Regex("(GSI|INDEX)(_KEY)?$").containsMatchIn(it) }
        assertTrue(indexes.isNotEmpty())
        val missing = indexes.filterValues { it !in indexNames }
        assertEquals(emptyMap(), missing, "index constants with no index in ddb-schema.json")
    }

    @Test
    fun `the admin catalog tables have the keys their repositories use`() {
        val schema = DynamoDbLocal.schema

        val profileEmail = schema.getValue(DynamoDBConstants.CUSTOMER_PROFILE_TABLE).index(DynamoDBConstants.CUSTOMER_PROFILE_EMAIL_GSI)
        assertEquals(listOf(DynamoDBConstants.CUSTOMER_PROFILE_EMAIL_LOWER_KEY), profileEmail.keySchema.map { it.attributeName })
        assertEquals("INCLUDE", profileEmail.projection.projectionType)
        assertEquals(setOf("customerId", "username", "client", "createdAt"), profileEmail.projection.nonKeyAttributes?.toSet())

        val keys = schema.getValue(DynamoDBConstants.SYSTEM_API_KEYS_TABLE)
        assertEquals(listOf("keyId"), keys.keySchema.map { it.attributeName })
        val kindIndex = keys.index(DynamoDBConstants.SYSTEM_API_KEYS_KIND_INDEX)
        assertEquals(listOf("kind", "kindSort"), kindIndex.keySchema.map { it.attributeName })
        assertEquals("ALL", kindIndex.projection.projectionType)

        val keyUsage = schema.getValue(DynamoDBConstants.SYSTEM_API_KEY_USAGE_TABLE)
        assertEquals(listOf("keyId", "usageDate"), keyUsage.keySchema.map { it.attributeName })

        val audit = schema.getValue(DynamoDBConstants.ADMIN_AUDIT_LOG_TABLE)
        assertEquals(listOf("adminCustomerId", "sk"), audit.keySchema.map { it.attributeName })
        val targetIndex = audit.index(DynamoDBConstants.ADMIN_AUDIT_LOG_TARGET_INDEX)
        assertEquals(listOf("targetId", "ts"), targetIndex.keySchema.map { it.attributeName })
        assertEquals("ALL", targetIndex.projection.projectionType)
        assertEquals("expiresAt", audit.timeToLiveAttribute)

        val usage = schema.getValue(DynamoDBConstants.CUSTOMER_USAGE_TABLE)
        assertEquals(listOf("customerId", "usageDate"), usage.keySchema.map { it.attributeName })
    }

    @Test
    fun `the parts tables have the keys their repositories use`() {
        val parts = DynamoDbLocal.schema.getValue(DynamoDBConstants.PART_TABLE)
        assertEquals(listOf(DynamoDBConstants.PART_ID_KEY, DynamoDBConstants.PART_VERSION_KEY), parts.keySchema.map { it.attributeName })
        val byCreator = parts.index(DynamoDBConstants.PART_CREATOR_GSI)
        assertEquals(listOf(DynamoDBConstants.PART_CREATOR_KEY, DynamoDBConstants.PART_VERSION_KEY), byCreator.keySchema.map { it.attributeName })
        assertEquals("ALL", byCreator.projection.projectionType)

        val followers = DynamoDbLocal.schema.getValue(DynamoDBConstants.PART_FOLLOWERS_TABLE)
        assertEquals(
            listOf(DynamoDBConstants.PART_ID_KEY, DynamoDBConstants.PART_FOLLOWER_INSTRUCTION_ID_KEY),
            followers.keySchema.map { it.attributeName }
        )
        val byInstruction = followers.index(DynamoDBConstants.PART_FOLLOWERS_INSTRUCTION_GSI)
        assertEquals(
            listOf(DynamoDBConstants.PART_FOLLOWER_INSTRUCTION_ID_KEY, DynamoDBConstants.PART_ID_KEY),
            byInstruction.keySchema.map { it.attributeName }
        )
        assertEquals("ALL", byInstruction.projection.projectionType)
        val pending = followers.index(DynamoDBConstants.PART_FOLLOWERS_PENDING_GSI)
        assertEquals(
            listOf(DynamoDBConstants.PART_FOLLOWER_PENDING_FLAG_KEY, DynamoDBConstants.PART_FOLLOWER_PENDING_AT_KEY),
            pending.keySchema.map { it.attributeName }
        )
        assertEquals("INCLUDE", pending.projection.projectionType)
        assertEquals(
            setOf(
                DynamoDBConstants.PART_FOLLOWER_PENDING_RENDER_KEY, DynamoDBConstants.PART_FOLLOWER_PENDING_BY_KEY,
                DynamoDBConstants.PART_FOLLOWER_FAILED_CODE_KEY, DynamoDBConstants.PART_FOLLOWER_MODE_KEY,
            ),
            pending.projection.nonKeyAttributes?.toSet()
        )
    }

    @Test
    fun `the build listing index has the keys and projection of the chat listing index`() {
        val conversation = DynamoDbLocal.schema.getValue(DynamoDBConstants.CONVERSATION_TABLE)
        val build = conversation.index(DynamoDBConstants.CONVERSATION_BUILD_UPDATED_GSI_KEY)
        val chat = conversation.index(DynamoDBConstants.CONVERSATION_CUSTOMER_UPDATED_GSI_KEY)

        assertEquals(listOf(DynamoDBConstants.BUILD_CUSTOMER_ID_KEY, "updatedAt"), build.keySchema.map { it.attributeName })
        assertEquals("INCLUDE", build.projection.projectionType)
        assertEquals(chat.projection.nonKeyAttributes?.toSet(), build.projection.nonKeyAttributes?.toSet())
    }
}
