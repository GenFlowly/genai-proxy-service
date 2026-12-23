package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ToolMessage
import com.genflowly.models.api.CustomerTool
import com.genflowly.models.api.UpsertCustomerToolRequest
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.utils.CredentialHeaders
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * A tool's headers never spell a key out (UA-512): a credential header must
 * name a {{credential.…}}, and no header may hold a key-shaped token, so the
 * CustomerTools record never stores a key in plain text. Ids such as uuids
 * and ordinary values pass.
 */
class CustomerToolsPlainSecretTest {

    private val rows = mutableMapOf<Pair<String, String>, CustomerTool>()
    private val repository = mockk<CustomerToolsRepository>().also { repo ->
        coEvery { repo.getCustomerTool(any(), any()) } answers { rows[firstArg<String>() to secondArg<String>()] }
        coEvery { repo.saveCustomerTool(any(), any()) } answers {
            rows[firstArg<String>() to secondArg<CustomerTool>().name] = secondArg()
        }
    }
    private val service = CustomerToolsService(
        customerToolsRepository = repository,
        json = Json { ignoreUnknownKeys = true },
        httpClient = HttpClient(MockEngine { respond("{}") }),
        retrievalServerUrl = "http://retrieval:8000",
    )

    // Joined at run time: no key-shaped literal in the source.
    private val key = "sk-" + "proj-A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"

    private fun http(headers: String) = UpsertCustomerToolRequest(
        name = "create_linear_issue",
        description = "Create an issue in the customer's Linear workspace.",
        parameters = """{"type":"object","properties":{"title":{"type":"string"}},"required":["title"]}""",
        request = """{"method":"POST","url":"https://api.example.com/v1/issues","headers":$headers,"body":{"title":"{{args.title}}"}}""",
        credentialRef = "LINEAR",
        responseTransform = """{"mode":"text"}""",
    )

    private fun mcp(headers: String) = UpsertCustomerToolRequest(
        name = "linear_mcp",
        description = "The customer's Linear MCP server.",
        provider = "mcp",
        request = """{"url":"https://mcp.example.com/sse","headers":$headers}""",
        discoveredTools = """[{"name":"create_issue","description":"Create an issue"}]""",
    )

    private suspend fun refusedHeader(request: UpsertCustomerToolRequest): String? {
        val e = assertFailsWith<InvalidInputException> { service.saveTool("cust-1", request) }
        assertEquals(ToolMessage.TOOL_HEADER_PLAIN_TEXT_SECRET, e.serverMessage)
        return e.params["header"]?.toString()
    }

    @Test
    fun `a literal key in a credential header is refused and nothing is stored`() = runTest {
        assertEquals("Authorization", refusedHeader(http("""{"Authorization":"Bearer abc123"}""")))
        assertEquals("X-API-Key", refusedHeader(http("""{"X-API-Key":"plainvalue"}""")))
        assertEquals("Authorization", refusedHeader(mcp("""{"Authorization":"Bearer abc123"}""")))
        assertTrue(rows.isEmpty())
    }

    @Test
    fun `a key-shaped value in any header is refused`() = runTest {
        assertEquals("X-Custom", refusedHeader(http("""{"X-Custom":"$key"}""")))
        assertEquals("X-Custom", refusedHeader(mcp("""{"X-Custom":"$key"}""")))
        assertEquals("Authorization", refusedHeader(http("""{"Authorization":"{{credential.linear}} $key"}""")))
    }

    @Test
    fun `a header that names a credential, and ordinary headers, are saved`() = runTest {
        service.saveTool(
            "cust-1",
            http("""{"Authorization":"Bearer {{credential.linear}}","X-Request-Id":"123e4567-e89b-12d3-a456-426614174000","Accept":"application/json"}"""),
        )
        service.saveTool("cust-1", mcp("""{"Authorization":"Bearer {{credential.linear}}"}"""))
        assertEquals(setOf("create_linear_issue", "linear_mcp"), rows.keys.map { it.second }.toSet())
    }

    @Test
    fun `the shared rule tells a named credential from a spelled-out one`() {
        assertTrue(CredentialHeaders.holdsPlainSecret("cookie", "session=abc"))
        assertTrue(CredentialHeaders.holdsPlainSecret("X-Anything", "token $key"))
        assertFalse(CredentialHeaders.holdsPlainSecret(" Authorization ", "Bearer {{credential.github}}"))
        assertFalse(CredentialHeaders.holdsPlainSecret("X-Trace", "0af7651916cd43dd8448eb211c80319c"))
        assertFalse(CredentialHeaders.holdsPlainSecret("User-Agent", "genflowly-tools/1.0"))
    }
}
