package com.genflowly.utils

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** F-31 (UA-710): a deploy whose APP_ENV is missing masks subs like production does. */
class LogSanitizeTest {
    @Test
    fun `subs go out whole only when APP_ENV names a non-production stage`() {
        assertFalse(LogSanitize.showsFullSubs(null))
        assertFalse(LogSanitize.showsFullSubs(" "))
        assertFalse(LogSanitize.showsFullSubs("production"))
        assertFalse(LogSanitize.showsFullSubs("PRODUCTION"))
        assertTrue(LogSanitize.showsFullSubs("development"))
    }
}
