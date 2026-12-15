package com.genflowly.models

import com.genflowly.models.api.CustomerTool
import kotlin.test.Test
import kotlin.test.assertEquals

/** The names a step lists to call a customer tool, as the retrieval server names them. */
class CustomerToolNamesTest {

    private fun tool(provider: String, discoveredTools: String = "") = CustomerTool(
        name = "Notion", description = "", parameters = "", provider = provider, request = "{}",
        responseTransform = "", discoveredTools = discoveredTools,
    )

    @Test
    fun `an http tool is called by its own name`() {
        assertEquals(listOf("Notion"), tool("http").modelFacingNames())
    }

    @Test
    fun `an mcp record is called by record_tool for each pinned tool`() {
        val manifest = """[{"name":"search"},{"name":"create-page"},{"name":" "},{"description":"no name"}]"""
        assertEquals(listOf("notion_search", "notion_create_page"), tool("mcp", manifest).modelFacingNames())
    }

    @Test
    fun `an mcp record with no pinned manifest is called by nothing`() {
        assertEquals(emptyList(), tool("mcp").modelFacingNames())
        assertEquals(emptyList(), tool("mcp", "not json").modelFacingNames())
    }
}
