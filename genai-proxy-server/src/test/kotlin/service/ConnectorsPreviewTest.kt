package com.genflowly.service

import com.genflowly.models.api.DiscoverMcpConnectorRequest
import com.genflowly.models.api.PreviewOpenApiConnectorRequest
import com.genflowly.repository.CustomerToolsRepository
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.headersOf
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

/** A failed preview or discovery comes back from the retrieval server with its reason; the
 *  person sees that reason, never "unreachable". */
class ConnectorsPreviewTest {

    private fun service(reply: String) = ConnectorsService(
        customerToolsRepository = mockk<CustomerToolsRepository>(relaxed = true),
        json = Json { ignoreUnknownKeys = true },
        httpClient = HttpClient(MockEngine { respond(reply, headers = headersOf(HttpHeaders.ContentType, "application/json")) }),
        retrievalServerUrl = "http://retrieval:8000",
    )

    @Test
    fun `a failed preview keeps the retrieval server's reason and code though it names no title`() = runTest {
        val reply = """{"ok":false,"title":null,"server_url":null,"operations":[],"skipped":[],""" +
            """"error":"The spec URL returned HTTP 404.","code":"CONNECTOR_PREVIEW_HTTP_STATUS","params":{"status":"404"}}"""

        val result = service(reply).previewOpenApi("CU1", PreviewOpenApiConnectorRequest(specUrl = "https://httpbin.org/status/404"))

        assertFalse(result.ok)
        assertEquals("The spec URL returned HTTP 404.", result.error)
        assertEquals("CONNECTOR_PREVIEW_HTTP_STATUS", result.code)
        assertEquals(mapOf("status" to "404"), result.params)
        assertEquals("", result.title)
    }

    @Test
    fun `a failed discovery keeps its reason though it names no server`() = runTest {
        val reply = """{"ok":false,"server_name":null,"tool_count":0,"tools":[],""" +
            """"error":"That server is reachable but offers no tools.","code":"CONNECTOR_DISCOVER_NO_TOOLS"}"""

        val result = service(reply).discoverMcp("CU1", DiscoverMcpConnectorRequest(serverUrl = "https://mcp.example.com"))

        assertFalse(result.ok)
        assertEquals("CONNECTOR_DISCOVER_NO_TOOLS", result.code)
    }
}
