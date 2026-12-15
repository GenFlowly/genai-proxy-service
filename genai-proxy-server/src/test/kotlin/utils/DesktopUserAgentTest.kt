package com.genflowly.utils

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DesktopUserAgentTest {

    private val chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36"

    @Test
    fun `the Mac app's marker gives its runner id, lowercased`() {
        assertEquals(
            "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
            desktopRunnerId("$chrome GenflowlyDesktop/1.2.3 runner/7F1C2D3E-4A5B-4C6D-8E9F-0A1B2C3D4E5F"),
        )
    }

    @Test
    fun `a browser, iOS, or no user agent gives none`() {
        assertNull(desktopRunnerId(chrome))
        assertNull(desktopRunnerId("AI Wrapper/1.0 CFNetwork/1500 Darwin/24.0.0"))
        assertNull(desktopRunnerId(null))
        assertNull(desktopRunnerId(""))
    }

    @Test
    fun `a malformed marker gives none`() {
        assertNull(desktopRunnerId("$chrome GenflowlyDesktop/1.2.3 runner/abc"))
        assertNull(desktopRunnerId("$chrome GenflowlyDesktop/1.2.3"))
        assertNull(desktopRunnerId("$chrome GenflowlyDesktop/1.2.3 runner/7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5fXYZ"))
    }

    @Test
    fun `a malformed marker is logged once`() {
        val warnings = mutableListOf<String>()
        warnedMalformed.set(false)
        desktopRunnerId("$chrome GenflowlyDesktop/1.2.3 runner/abc") { warnings += it }
        desktopRunnerId("$chrome GenflowlyDesktop/1.2.3 runner/def") { warnings += it }
        desktopRunnerId(chrome) { warnings += it }
        assertEquals(1, warnings.size)
        assertTrue("runner/abc" in warnings.single())
    }

    @Test
    fun `runner ids are UUIDs`() {
        assertTrue(isRunnerId("7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"))
        assertFalse(isRunnerId("7F1C2D3E-4A5B-4C6D-8E9F-0A1B2C3D4E5F"))
        assertFalse(isRunnerId("../../etc"))
        assertFalse(isRunnerId(null))
    }
}
