package com.genflowly.models

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/** The reviewed file loads, and [ConnectorCatalog.parse] refuses every kind of bad entry. */
class ConnectorCatalogTest {

    private fun entry(
        id: String = "deepwiki",
        address: String = "https://mcp.deepwiki.com/mcp",
        connects: String = "none",
        logo: String = "deepwiki",
        descriptionKey: String = "connectorCatalog.deepwiki",
        name: String = "DeepWiki",
    ) = """{"id":"$id","name":"$name","descriptionKey":"$descriptionKey","logo":"$logo","address":"$address","connects":"$connects"}"""

    private fun catalog(vararg entries: String) = """{"entries":[${entries.joinToString(",")}]}"""

    private fun refused(text: String): String =
        assertFailsWith<IllegalStateException> { ConnectorCatalog.parse(text) }.message.orEmpty()

    @Test
    fun `the bundled catalog loads`() {
        val entries = ConnectorCatalog.response.entries
        assertTrue(entries.isNotEmpty())
        assertTrue(entries.all { it.address.startsWith("https://") })
    }

    @Test
    fun `a well-formed entry is accepted`() {
        assertEquals("deepwiki", ConnectorCatalog.parse(catalog(entry())).entries.single().id)
    }

    @Test
    fun `an address that is not https is refused`() {
        assertTrue("https" in refused(catalog(entry(address = "http://mcp.deepwiki.com/mcp"))))
        assertTrue("https" in refused(catalog(entry(address = "ftp://mcp.deepwiki.com/mcp"))))
        assertTrue("https" in refused(catalog(entry(address = "mcp.deepwiki.com/mcp"))))
    }

    @Test
    fun `an address with a user, a port, a query or a fragment is refused`() {
        refused(catalog(entry(address = "https://me:pw@mcp.deepwiki.com/mcp")))
        refused(catalog(entry(address = "https://mcp.deepwiki.com:8443/mcp")))
        refused(catalog(entry(address = "https://mcp.deepwiki.com/mcp?token=abc")))
        refused(catalog(entry(address = "https://mcp.deepwiki.com/mcp#x")))
        refused(catalog(entry(address = "https:///mcp")))
    }

    @Test
    fun `a missing field is refused`() {
        val withoutAddress = """{"id":"deepwiki","name":"DeepWiki","descriptionKey":"connectorCatalog.deepwiki","logo":"deepwiki","connects":"none"}"""
        assertTrue("address" in refused(catalog(withoutAddress)))
        val withoutConnects = """{"id":"deepwiki","name":"DeepWiki","descriptionKey":"connectorCatalog.deepwiki","logo":"deepwiki","address":"https://mcp.deepwiki.com/mcp"}"""
        assertTrue("connects" in refused(catalog(withoutConnects)))
    }

    @Test
    fun `an unknown field or a way of connecting not offered yet is refused`() {
        refused(catalog(entry().removeSuffix("}") + ""","issuer":"auth.example.com"}"""))
        refused(catalog(entry(connects = "sign-in")))
    }

    @Test
    fun `blank or malformed values are refused`() {
        refused(catalog(entry(name = " ")))
        refused(catalog(entry(id = "Deep Wiki")))
        refused(catalog(entry(logo = "deep-wiki")))
        refused(catalog(entry(descriptionKey = "deepwiki")))
    }

    @Test
    fun `a repeated id or address and an empty list are refused`() {
        refused(catalog(entry(), entry(address = "https://other.example.com/mcp")))
        refused(catalog(entry(), entry(id = "other")))
        refused(catalog())
    }
}
