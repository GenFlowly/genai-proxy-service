package com.genflowly.utils

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class ProfileFieldsTest {
    @Test
    fun `a name that holds an email address is not shown to other people (UA-808)`() {
        for (name in listOf("jane.doe@example.com", " Jane.Doe+x@Example.co.uk ", "Jane <jane@example.com>", "jane@localhost", "abc123@privaterelay.appleid.com")) {
            assertNull(nameShownToOthers(name), name)
        }
    }

    @Test
    fun `any other name is shown as it is`() {
        for (name in listOf("Jane Doe", "@jane", "Jane @ Acme", "Zoë", "J")) assertEquals(name, nameShownToOthers(name))
        assertNull(nameShownToOthers(null))
    }
}
