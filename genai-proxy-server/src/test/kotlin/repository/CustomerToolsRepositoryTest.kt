package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_TOOLS_TABLE
import com.genflowly.models.api.CustomerTool
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.BeforeEach
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeDefinition
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BillingMode
import software.amazon.awssdk.services.dynamodb.model.KeySchemaElement
import software.amazon.awssdk.services.dynamodb.model.KeyType
import software.amazon.awssdk.services.dynamodb.model.ResourceNotFoundException
import software.amazon.awssdk.services.dynamodb.model.ScalarAttributeType
import java.net.URI
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The CustomerTools table's reads and writes against DynamoDB Local, with the CDK table's
 * keys. Runs when DYNAMODB_LOCAL_ENDPOINT is set (e.g. http://localhost:8000), else skips:
 *   docker run -d -p 127.0.0.1:8000:8000 amazon/dynamodb-local
 */
class CustomerToolsRepositoryTest {

    private val endpoint: String? = System.getenv("DYNAMODB_LOCAL_ENDPOINT")
    private lateinit var client: DynamoDbClient
    private lateinit var repository: CustomerToolsRepository

    @BeforeEach
    fun setUp() {
        assumeTrue(!endpoint.isNullOrBlank(), "DYNAMODB_LOCAL_ENDPOINT is not set")
        client = DynamoDbClient.builder()
            .endpointOverride(URI(endpoint!!))
            .region(Region.US_EAST_1)
            .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("local", "local")))
            .build()
        try {
            client.deleteTable { it.tableName(CUSTOMER_TOOLS_TABLE) }
        } catch (_: ResourceNotFoundException) {
        }
        client.createTable { table ->
            table.tableName(CUSTOMER_TOOLS_TABLE)
                .billingMode(BillingMode.PAY_PER_REQUEST)
                .attributeDefinitions(
                    AttributeDefinition.builder().attributeName("customerId").attributeType(ScalarAttributeType.S).build(),
                    AttributeDefinition.builder().attributeName("name").attributeType(ScalarAttributeType.S).build(),
                )
                .keySchema(
                    KeySchemaElement.builder().attributeName("customerId").keyType(KeyType.HASH).build(),
                    KeySchemaElement.builder().attributeName("name").keyType(KeyType.RANGE).build(),
                )
        }
        repository = CustomerToolsRepository(client, KotlinLogging.logger {})
    }

    private val deepwiki = CustomerTool(
        name = "deepwiki_docs",
        description = "The DeepWiki docs tools, from the MCP server at mcp.deepwiki.com (1 approved tool).",
        parameters = "",
        provider = "mcp",
        request = """{"url":"https://mcp.deepwiki.com/mcp"}""",
        responseTransform = "",
        discoveredTools = """[{"name":"ask_question"}]""",
        originRef = "https://mcp.deepwiki.com/mcp",
        label = "DeepWiki docs",
        createdAt = "2026-12-15T00:00:00Z",
    )

    @Test
    fun `the name a connection was given reads back from a get and a list`() = runTest {
        repository.saveCustomerTool("CU-A", deepwiki)

        assertEquals("DeepWiki docs", repository.getCustomerTool("CU-A", "deepwiki_docs")?.label)
        assertEquals(listOf("DeepWiki docs"), repository.listCustomerTools("CU-A").map { it.label })
    }

    @Test
    fun `a row saved before connections had names reads back with none`() = runTest {
        client.putItem { put ->
            put.tableName(CUSTOMER_TOOLS_TABLE).item(
                mapOf(
                    "customerId" to AttributeValue.fromS("CU-A"),
                    "name" to AttributeValue.fromS("deepwiki"),
                    "provider" to AttributeValue.fromS("mcp"),
                    "request" to AttributeValue.fromS("""{"url":"https://mcp.deepwiki.com/mcp"}"""),
                    "status" to AttributeValue.fromS("active"),
                )
            )
        }

        assertEquals("", repository.getCustomerTool("CU-A", "deepwiki")?.label)
    }
}
