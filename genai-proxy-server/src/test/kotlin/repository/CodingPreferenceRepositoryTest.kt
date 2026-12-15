package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CODING_PREFERENCES_TABLE
import com.genflowly.models.api.CodingPreference
import com.genflowly.models.api.CodingScope
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.BeforeEach
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeDefinition
import software.amazon.awssdk.services.dynamodb.model.BillingMode
import software.amazon.awssdk.services.dynamodb.model.KeySchemaElement
import software.amazon.awssdk.services.dynamodb.model.KeyType
import software.amazon.awssdk.services.dynamodb.model.ResourceNotFoundException
import software.amazon.awssdk.services.dynamodb.model.ScalarAttributeType
import java.net.URI
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The CodingPreferences table's reads and writes against DynamoDB Local, with the CDK table's
 * keys. Runs when DYNAMODB_LOCAL_ENDPOINT is set (e.g. http://localhost:8000), else skips:
 *   docker run -d -p 127.0.0.1:8000:8000 amazon/dynamodb-local
 */
class CodingPreferenceRepositoryTest {

    private val endpoint: String? = System.getenv("DYNAMODB_LOCAL_ENDPOINT")
    private lateinit var client: DynamoDbClient
    private lateinit var repository: CodingPreferenceRepository

    @BeforeEach
    fun setUp() {
        assumeTrue(!endpoint.isNullOrBlank(), "DYNAMODB_LOCAL_ENDPOINT is not set")
        client = DynamoDbClient.builder()
            .endpointOverride(URI(endpoint!!))
            .region(Region.US_EAST_1)
            .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("local", "local")))
            .build()
        try {
            client.deleteTable { it.tableName(CODING_PREFERENCES_TABLE) }
        } catch (_: ResourceNotFoundException) {
        }
        client.createTable { table ->
            table.tableName(CODING_PREFERENCES_TABLE)
                .billingMode(BillingMode.PAY_PER_REQUEST)
                .attributeDefinitions(
                    AttributeDefinition.builder().attributeName("customerId").attributeType(ScalarAttributeType.S).build(),
                    AttributeDefinition.builder().attributeName("scope").attributeType(ScalarAttributeType.S).build(),
                )
                .keySchema(
                    KeySchemaElement.builder().attributeName("customerId").keyType(KeyType.HASH).build(),
                    KeySchemaElement.builder().attributeName("scope").keyType(KeyType.RANGE).build(),
                )
        }
        repository = CodingPreferenceRepository(client, KotlinLogging.logger {})
    }

    private fun preference(scope: String, id: String, level: String) = CodingPreference(scope, id, level, "CU-A", "2026-12-12T10:00:00Z")

    @Test
    fun `a saved preference reads back under its account and scope`() = runTest {
        repository.put("CU-A", preference("chat", "C1", "edit"))
        assertEquals(preference("chat", "C1", "edit"), repository.get("CU-A", CodingScope.CHAT, "C1"))
        assertNull(repository.get("CU-A", CodingScope.PROJECT, "C1"))
        assertNull(repository.get("CU-B", CodingScope.CHAT, "C1"))
    }

    @Test
    fun `saving again replaces the level`() = runTest {
        repository.put("CU-A", preference("project", "P1", "read"))
        repository.put("CU-A", preference("project", "P1", "edit_and_run"))
        assertEquals("edit_and_run", repository.get("CU-A", CodingScope.PROJECT, "P1")?.level)
    }

    @Test
    fun `list gives only the account's preferences, across pages of ids with a hash in them`() = runTest {
        repository.put("CU-A", preference("chat", "C1", "edit"))
        repository.put("CU-A", preference("agent", "GRP#1", "read"))
        repository.put("CU-B", preference("chat", "C9", "edit"))
        assertEquals(
            setOf("chat" to "C1", "agent" to "GRP#1"),
            repository.list("CU-A").map { it.scope to it.id }.toSet(),
        )
    }

    @Test
    fun `delete says whether there was one`() = runTest {
        repository.put("CU-A", preference("chat", "C1", "edit"))
        assertFalse(repository.delete("CU-B", CodingScope.CHAT, "C1"))
        assertTrue(repository.delete("CU-A", CodingScope.CHAT, "C1"))
        assertFalse(repository.delete("CU-A", CodingScope.CHAT, "C1"))
        assertNull(repository.get("CU-A", CodingScope.CHAT, "C1"))
    }
}
