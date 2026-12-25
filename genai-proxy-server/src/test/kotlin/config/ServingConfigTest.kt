package com.genflowly.config

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ServingConfigTest {
    private fun config(environment: String, vararg vars: Pair<String, String>) =
        ServingConfig.fromEnv(environment) { name -> vars.toMap()[name] }

    @Test
    fun `production serves no docs unless asked to`() {
        assertFalse(config("production").apiDocsEnabled)
        assertTrue(config("production", "API_DOCS_ENABLED" to "true").apiDocsEnabled)
        assertTrue(config("development").apiDocsEnabled)
        assertFalse(config("development", "API_DOCS_ENABLED" to "false").apiDocsEnabled)
    }

    @Test
    fun `origins and headers are read lowercase, without trailing slashes`() {
        val serving = config(
            "production",
            "CORS_ALLOWED_ORIGINS" to " https://GenFlowly.com/, https://www.genflowly.com ,",
            "CORS_ALLOWED_HEADERS_EXTRA" to "X-Extension",
        )
        assertEquals(setOf("https://genflowly.com", "https://www.genflowly.com"), serving.corsAllowedOrigins)
        assertEquals(setOf("x-extension"), serving.corsExtraHeaders)
        assertEquals(emptySet(), config("production").corsAllowedOrigins)
    }
}
