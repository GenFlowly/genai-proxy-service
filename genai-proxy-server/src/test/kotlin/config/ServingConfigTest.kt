package com.genflowly.config

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ServingConfigTest {
    private fun config(environment: String, vararg vars: Pair<String, String>) =
        ServingConfig.fromEnv(environment) { name -> vars.toMap()[name] }

    @Test
    fun `docs are served only when API_DOCS_ENABLED is true, whatever APP_ENV says`() {
        assertFalse(config("production").apiDocsEnabled)
        assertFalse(config("development").apiDocsEnabled)
        assertFalse(config(ServingConfig.environmentOf(null)).apiDocsEnabled)
        assertFalse(config("prodution").apiDocsEnabled)
        assertFalse(config("development", "API_DOCS_ENABLED" to "yes").apiDocsEnabled)
        assertTrue(config("development", "API_DOCS_ENABLED" to "true").apiDocsEnabled)
        assertTrue(config("production", "API_DOCS_ENABLED" to "TRUE").apiDocsEnabled)
    }

    @Test
    fun `origins are read lowercase, without trailing slashes`() {
        val serving = config("production", "CORS_ALLOWED_ORIGINS" to " https://GenFlowly.com/, https://www.genflowly.com ,")
        assertEquals(setOf("https://genflowly.com", "https://www.genflowly.com"), serving.corsAllowedOrigins)
        assertEquals(emptySet(), config("production").corsAllowedOrigins)
    }

    @Test
    fun `content logging is off unless asked for, and never in production (UA-710)`() {
        assertFalse(config("development").logContent)
        assertFalse(config("production").logContent)
        assertFalse(config("production", "LOG_CONTENT" to "true").logContent)
        assertTrue(config("development", "LOG_CONTENT" to "true").logContent)
        assertFalse(ServingConfig.contentLoggingAllowed("production", "TRUE"))
        assertFalse(ServingConfig.contentLoggingAllowed("development", "1"))
    }

    @Test
    fun `item limits have defaults, take positive overrides, and give one customer a quarter of the public ones`() {
        val mib = 1024L * 1024
        assertEquals(ItemLimits(publicHeapBytes = 16 * mib, publicItems = 1_000, textCacheBytes = 8 * mib), config("production").items)
        assertEquals(ItemLimits(), config("production", "PUBLIC_ITEMS_HEAP_BYTES" to "0", "PUBLIC_ITEMS_MAX" to "-1", "TEXT_CACHE_BYTES" to "lots").items)
        val set = config("production", "PUBLIC_ITEMS_HEAP_BYTES" to "400", "PUBLIC_ITEMS_MAX" to "3", "TEXT_CACHE_BYTES" to "5").items
        assertEquals(ItemLimits(400, 3, 5), set)
        assertEquals(100L to 1, set.publicHeapBytesPerCustomer to set.publicItemsPerCustomer)
    }

    @Test
    fun `request limits have safe defaults and take positive overrides`() {
        val defaults = config("production")
        assertEquals(ServingConfig.DEFAULT_REQUEST_BODY_LIMIT_BYTES, defaults.requestBodyLimitBytes)
        assertEquals(ServingConfig.DEFAULT_RATE_LIMIT_PER_IP_PER_MINUTE, defaults.rateLimitPerIpPerMinute)
        assertEquals(64L * 1024 * 1024, defaults.requestBodyBudgetBytes)
        assertEquals(16L * 1024 * 1024, defaults.requestBodyClientBudgetBytes)
        assertEquals(15L, defaults.requestBodyIdleTimeoutSeconds)
        assertEquals(120L, defaults.requestBodyReadTimeoutSeconds)
        assertEquals(256L * 1024, defaults.webSocketMaxFrameBytes)
        val set = config("production", "REQUEST_BODY_LIMIT_BYTES" to "1024", "RATE_LIMIT_PER_IP_PER_MINUTE" to "0", "SYNC_VECTORS_BODY_LIMIT_BYTES" to "-5")
        assertEquals(1024L, set.requestBodyLimitBytes)
        assertEquals(0, set.rateLimitPerIpPerMinute)
        assertEquals(ServingConfig.DEFAULT_SYNC_VECTORS_BODY_LIMIT_BYTES, set.syncVectorsBodyLimitBytes)
    }
}
