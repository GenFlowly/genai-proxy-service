package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_TOOLS_TABLE
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.models.api.CustomerTool
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * The CustomerTools table's reads and writes against DynamoDB Local, with the CDK table's
 * keys ([DynamoDbLocal]).
 */
@Tag("contract")
class CustomerToolsRepositoryTest {

    private val client: DynamoDbClient = DynamoDbLocal.client
    private lateinit var repository: CustomerToolsRepository

    @BeforeEach
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_TOOLS_TABLE)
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

    @Test
    fun `rows are replaced together or not at all, and only the customer's own`() = runTest {
        repository.saveCustomerTool("CU-A", deepwiki)
        repository.saveCustomerTool("CU-B", deepwiki)
        val before = repository.listCustomerTools("CU-A")

        val small = deepwiki.copy(name = "small")
        val large = deepwiki.copy(name = "large", discoveredTools = "x".repeat(450_000))
        assertTrue(assertFailsWith<Exception> { repository.replaceCustomerTools("CU-A", listOf(small, large), listOf("deepwiki_docs"), "2026-12-16T00:00:00Z") }.isTooLargeForDynamoDb())
        assertEquals(before, repository.listCustomerTools("CU-A"))

        repository.replaceCustomerTools("CU-A", listOf(small), listOf("deepwiki_docs"), "2026-12-16T00:00:00Z")
        assertEquals(listOf("small" to "2026-12-16T00:00:00Z"), repository.listCustomerTools("CU-A").map { it.name to it.updatedAt })
        assertEquals(listOf("deepwiki_docs"), repository.listCustomerTools("CU-B").map { it.name })
    }

    @Test
    fun `more rows than one transaction holds are all replaced`() = runTest {
        val old = (1..130).map { "old_$it" }
        old.forEach { repository.saveCustomerTool("CU-A", deepwiki.copy(name = it)) }
        repository.replaceCustomerTools("CU-A", listOf(deepwiki), old, "2026-12-16T00:00:00Z")
        assertEquals(listOf("deepwiki_docs"), repository.listCustomerTools("CU-A").map { it.name })
    }
}
