package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ToolMessage
import com.genflowly.models.api.UpsertCustomerToolRequest
import com.genflowly.utils.HostResolver
import java.io.File
import java.net.InetAddress
import java.net.UnknownHostException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * F-20 (UA-699): a custom tool or MCP server is reached by the engine from inside the platform's
 * network, so its host must be public, and its headers can't carry model-chosen values or the
 * headers the connection and the platform's services own.
 */
class CustomerToolsHostRulesTest {
    private val resolver = HostResolver { host ->
        when (host) {
            "api.vendor.com", "mcp.vendor.com" -> listOf(InetAddress.getByName("93.184.215.14"))
            "intranet.vendor.com" -> listOf(InetAddress.getByName("172.20.0.4"))
            else -> throw UnknownHostException(host)
        }
    }

    private fun http(url: String = "https://api.vendor.com/v1/issues/{{args.id}}", headers: String = """{"Authorization":"Bearer {{credential.api_key}}"}""") =
        UpsertCustomerToolRequest(
            name = "create_issue",
            description = "Create an issue in the customer's tracker.",
            parameters = """{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}""",
            provider = "http",
            request = """{"method":"POST","url":"$url","headers":$headers,"body":{"id":"{{args.id}}"}}""",
            credentialRef = "TRACKER",
            responseTransform = """{"mode":"text","maxChars":8000}""",
        )

    private fun mcp(url: String = "https://mcp.vendor.com/mcp", headers: String = """{"Authorization":"Bearer {{credential.token}}"}""") =
        UpsertCustomerToolRequest(
            name = "vendor_mcp",
            description = "The customer's vendor workspace, over MCP.",
            provider = "mcp",
            request = """{"url":"$url","headers":$headers}""",
            discoveredTools = """[{"name":"search","description":"Search.","inputSchema":{"type":"object","properties":{}}}]""",
            credentialRef = "VENDOR",
        )

    private fun refusal(request: UpsertCustomerToolRequest) =
        assertFailsWith<InvalidInputException> { CustomerToolValidator.validate(request, resolver) }.serverMessage

    @Test
    fun `a tool on a public host with a credential header is accepted`() {
        CustomerToolValidator.validate(http(), resolver)
        CustomerToolValidator.validate(mcp(), resolver)
        CustomerToolValidator.validate(http(url = "https://api.vendor.com:8443/v1/{{args.id}}"), resolver)
    }

    @Test
    fun `a tool may not point inside the network`() {
        listOf(
            "https://10.1.2.3/v1", "https://169.254.169.254/latest", "https://[fdaa::3]:5001/runs",
            "https://genai-retrieval-server-production.flycast/runs/{{args.id}}/cancel",
            "https://proxy.internal/v1", "https://localhost/v1", "https://intranet.vendor.com/v1",
        ).forEach { url -> assertEquals(ToolMessage.TOOL_URL_HOST_REFUSED, refusal(http(url = url)), url) }
        assertEquals(ToolMessage.TOOL_MCP_URL_HOST_REFUSED, refusal(mcp(url = "https://engine.internal/mcp")))
        assertEquals(ToolMessage.TOOL_MCP_URL_HOST_REFUSED, refusal(mcp(url = "https://intranet.vendor.com/mcp")))
    }

    @Test
    fun `header values may not carry the model's arguments`() {
        assertEquals(ToolMessage.TOOL_HEADER_ARGS_PLACEHOLDER, refusal(http(headers = """{"X-Api-Key":"{{args.id}}"}""")))
    }

    @Test
    fun `headers the connection or the platform owns are refused`() {
        listOf("Host", "Cookie", "X-Forwarded-For", "X-Customer-Id", "X-Service-Signature", "Transfer-Encoding", "Proxy-Authorization", "X-Client-App")
            .forEach { name -> assertEquals(ToolMessage.TOOL_HEADER_NAME_NOT_ALLOWED, refusal(http(headers = """{"$name":"x"}""")), name) }
        assertEquals(ToolMessage.TOOL_HEADER_NAME_NOT_ALLOWED, refusal(mcp(headers = """{"Host":"evil.example"}""")))
    }

    @Test
    fun `refuses the headers the engine drops and no other`() {
        val cases = Json.parseToJsonElement(File("../genai-engine/tests/fixtures/tool_headers.json").readText()).jsonObject
        fun names(of: String) = cases.getValue(of).jsonArray.map { it.jsonPrimitive.content }
        for (name in names("reserved") + names("routing")) {
            assertFailsWith<InvalidInputException>(name) { CustomerToolValidator.validateHeaderShape(name, "x") }
            assertFailsWith<InvalidInputException>(name) { CustomerToolValidator.validate(http(headers = """{"$name":"x"}"""), resolver) }
        }
        for (name in names("allowed")) CustomerToolValidator.validateHeaderShape(name, "x")
        // Only the routing ones are sent until every key is held to its addresses, so only they stop then.
        for (of in listOf("reserved", "routing", "allowed")) for (name in names(of)) {
            assertEquals(of == "routing", CustomerToolValidator.hasRoutingHeader("""{"url":"https://crm.example.com/mcp","headers":{"X-Team":"a","$name":"x"}}"""), name)
        }
        for (none in listOf("", "{", "[]", "{}", """{"headers":["Cookie"]}""")) assertEquals(false, CustomerToolValidator.hasRoutingHeader(none), none)
    }

    @Test
    fun `header names and values that can't be sent are refused`() {
        assertEquals(ToolMessage.TOOL_HEADER_INVALID, refusal(http(headers = """{"X-Trace":"a\r\nX-Injected: b"}""")))
        assertEquals(ToolMessage.TOOL_HEADER_INVALID, refusal(http(headers = """{"Bad Name":"x"}""")))
    }

    @Test
    fun `an Authorization header must name the tool's credential`() {
        assertEquals(ToolMessage.TOOL_HEADER_PLAIN_TEXT_SECRET, refusal(http(headers = """{"Authorization":"Basic"}""")))
        assertEquals(ToolMessage.TOOL_HEADER_ARGS_PLACEHOLDER, refusal(http(headers = """{"Authorization":"Bearer {{args.id}}"}""")))
    }
}
