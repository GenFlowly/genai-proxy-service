package com.genflowly.models

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class VendorPricingUrlsTest {

    @Test
    fun `the bundled config gives the native vendors a rate card link, every one an https URL`() {
        listOf("openai", "anthropic", "gemini", "xai").forEach { id ->
            assertTrue(VendorPricingUrls.of(id)?.startsWith("https://") == true, id)
        }
        assertEquals(VendorPricingUrls.of("openai"), VendorPricingUrls.of("OpenAI"))
        assertTrue(VendorPricingUrls.byProvider.values.all { it.startsWith("https://") })
        assertNull(VendorPricingUrls.of("no-such-vendor"))
    }

    @Test
    fun `only absolute https URLs survive parsing`() {
        val parsed = VendorPricingUrls.parse(
            """
            {"vendors": {
              "Good": " https://example.com/pricing#api ",
              "plain": "http://example.com/pricing",
              "script": "javascript:alert(1)",
              "relative": "/pricing",
              "creds": "https://user:pass@example.com/",
              "number": 42,
              "broken": "https://exa mple.com"
            }}
            """.trimIndent()
        )
        assertEquals(mapOf("good" to "https://example.com/pricing#api"), parsed)
    }
}
