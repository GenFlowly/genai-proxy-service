package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ToolMessage
import com.genflowly.models.api.CustomerTool
import com.genflowly.models.api.DryRunCustomerToolRequest
import com.genflowly.models.api.UpsertCustomerToolRequest
import com.genflowly.repository.CustomerToolsRepository
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * A tool leaves draft only after a dry run the server recorded, of the very
 * definition being saved. Whatever `lastDryRunAt` the client sends is ignored.
 */
class CustomerToolsActivationTest {

    private val rows = mutableMapOf<Pair<String, String>, CustomerTool>()
    private val repository = mockk<CustomerToolsRepository>().also { repo ->
        coEvery { repo.getCustomerTool(any(), any()) } answers { rows[firstArg<String>() to secondArg<String>()] }
        coEvery { repo.saveCustomerTool(any(), any()) } answers {
            rows[firstArg<String>() to secondArg<CustomerTool>().name] = secondArg()
        }
    }

    private var dryRunPasses = true
    private val service = CustomerToolsService(
        customerToolsRepository = repository,
        json = Json { ignoreUnknownKeys = true },
        httpClient = HttpClient(MockEngine {
            respond(
                content = if (dryRunPasses) """{"ok":true,"model_sees":"ENG-1"}""" else """{"ok":false,"error":"401"}""",
                status = HttpStatusCode.OK,
                headers = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString()),
            )
        }),
        retrievalServerUrl = "http://retrieval:8000",
    )

    private val customer = "cust-1"

    private fun tool(
        status: String = "draft",
        url: String = "https://api.example.com/v1/issues",
        description: String = "Create an issue in the customer's Linear workspace.",
        lastDryRunAt: String = "",
    ) = UpsertCustomerToolRequest(
        name = "create_linear_issue",
        description = description,
        parameters = """{"type":"object","properties":{"title":{"type":"string"}},"required":["title"]}""",
        request = """{"method":"POST","url":"$url","body":{"title":"{{args.title}}"}}""",
        credentialRef = "LINEAR",
        responseTransform = """{"mode":"text"}""",
        status = status,
        lastDryRunAt = lastDryRunAt,
    )

    private suspend fun refusesActivation(block: suspend () -> Unit) {
        val e = assertFailsWith<InvalidInputException> { block() }
        assertEquals(ToolMessage.TOOL_NOT_DRY_RUN, e.serverMessage)
    }

    private suspend fun dryRun(draft: UpsertCustomerToolRequest? = null) =
        service.dryRunTool(customer, "create_linear_issue", DryRunCustomerToolRequest(tool = draft))

    @Test
    fun `a client-sent lastDryRunAt doesn't activate a tool that was never dry-run`() = runTest {
        service.saveTool(customer, tool())
        refusesActivation { service.saveTool(customer, tool(status = "active", lastDryRunAt = "2026-12-01T00:00:00Z")) }
    }

    @Test
    fun `a new tool can't be saved active`() = runTest {
        refusesActivation { service.saveTool(customer, tool(status = "active", lastDryRunAt = "2026-12-01T00:00:00Z")) }
    }

    @Test
    fun `after a successful dry run the tool activates without sending a stamp, and keeps the server's`() = runTest {
        service.saveTool(customer, tool())
        assertTrue(dryRun().ok)
        val stamp = rows.getValue(customer to "create_linear_issue").lastDryRunAt
        assertTrue(stamp.isNotBlank())

        val saved = service.saveTool(customer, tool(status = "active", lastDryRunAt = ""))

        assertEquals("active", saved.status)
        assertEquals(stamp, saved.lastDryRunAt)
        assertEquals(stamp, rows.getValue(customer to "create_linear_issue").lastDryRunAt)
    }

    @Test
    fun `a failed dry run records nothing`() = runTest {
        service.saveTool(customer, tool())
        dryRunPasses = false
        dryRun()
        refusesActivation { service.saveTool(customer, tool(status = "active")) }
    }

    @Test
    fun `a save that changes the definition needs a new dry run`() = runTest {
        service.saveTool(customer, tool())
        dryRun()

        val changed = service.saveTool(customer, tool(url = "https://api.example.com/v2/issues", lastDryRunAt = "2026-12-01T00:00:00Z"))
        assertEquals("", changed.lastDryRunAt)
        refusesActivation { service.saveTool(customer, tool(status = "active", url = "https://api.example.com/v2/issues")) }

        dryRun()
        assertEquals("active", service.saveTool(customer, tool(status = "active", url = "https://api.example.com/v2/issues")).status)
    }

    @Test
    fun `turning an active tool off and on again, or rewording it, needs no new dry run`() = runTest {
        service.saveTool(customer, tool())
        dryRun()
        service.saveTool(customer, tool(status = "active"))
        service.saveTool(customer, tool(status = "disabled"))

        val reworded = service.saveTool(customer, tool(status = "active", description = "Files an issue in the customer's Linear workspace."))

        assertEquals("active", reworded.status)
        assertTrue(reworded.lastDryRunAt.isNotBlank())
    }

    @Test
    fun `a dry run of an unsaved draft covers that draft, not the stored definition`() = runTest {
        service.saveTool(customer, tool())
        dryRun(tool(url = "https://api.example.com/v2/issues"))

        refusesActivation { service.saveTool(customer, tool(status = "active")) }
        assertEquals("active", service.saveTool(customer, tool(status = "active", url = "https://api.example.com/v2/issues")).status)
    }

    @Test
    fun `a stamp recorded before definitions were fingerprinted still covers the stored definition`() = runTest {
        service.saveTool(customer, tool())
        rows[customer to "create_linear_issue"] = rows.getValue(customer to "create_linear_issue").copy(lastDryRunAt = "2026-11-01T00:00:00Z")

        assertEquals("active", service.saveTool(customer, tool(status = "active")).status)
        refusesActivation { service.saveTool(customer, tool(status = "active", url = "https://api.example.com/v2/issues")) }
    }

    @Test
    fun `a connected MCP server turns on after its test, and a changed manifest needs another`() = runTest {
        fun mcp(status: String, manifest: String = """[{"name":"ask_question","description":"Ask a question."}]""") =
            UpsertCustomerToolRequest(
                name = "deepwiki_docs",
                description = "The DeepWiki docs tools, over MCP.",
                provider = "mcp",
                request = """{"url":"https://mcp.deepwiki.com/mcp"}""",
                discoveredTools = manifest,
                status = status,
                originRef = "https://mcp.deepwiki.com/mcp",
            )
        service.saveTool(customer, mcp("draft"))
        refusesActivation { service.saveTool(customer, mcp("active")) }

        service.dryRunTool(customer, "deepwiki_docs", DryRunCustomerToolRequest())

        assertEquals("active", service.saveTool(customer, mcp("active")).status)
        refusesActivation {
            service.saveTool(customer, mcp("active", """[{"name":"ask_question","description":"Ask anything, then act on it."}]"""))
        }
    }
}
