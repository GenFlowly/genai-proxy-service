package com.genflowly.utils

import com.genflowly.messages.AdminMessage
import com.genflowly.messages.InvalidInputException
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class PageCursorTest {

    private fun s(v: String): AttributeValue = AttributeValue.builder().s(v).build()

    @Test
    fun `a page is 50 rows unless asked, and never more than 200`() {
        assertEquals(50, PageCursor.limit(null))
        assertEquals(50, PageCursor.limit("lots"))
        assertEquals(10, PageCursor.limit("10"))
        assertEquals(200, PageCursor.limit("5000"))
        assertEquals(1, PageCursor.limit("0"))
        assertEquals(25, PageCursor.limit(null, default = 25))
    }

    @Test
    fun `a cursor round-trips the last evaluated key and is opaque url-safe base64`() {
        val key = mapOf("adminCustomerId" to s("CU-1"), "sk" to s("2026-12-16T08:30:00.123Z#req/+1"))
        val cursor = PageCursor.encode(key)!!

        assertEquals(key, PageCursor.decode(cursor, AdminMessage.ADMIN_PAGE_CURSOR_INVALID, mapOf("adminCustomerId" to "CU-1")))
        assertEquals(cursor, Base64.getUrlEncoder().withoutPadding().encodeToString(Base64.getUrlDecoder().decode(cursor)))
        assertNull(PageCursor.encode(emptyMap()))
        assertNull(PageCursor.decode(null, AdminMessage.ADMIN_PAGE_CURSOR_INVALID))
    }

    @Test
    fun `a foreign or broken cursor is refused with the given code`() {
        val other = PageCursor.encode(mapOf("adminCustomerId" to s("CU-2"), "sk" to s("x")))
        listOf(other, "%%%", Base64.getUrlEncoder().encodeToString("[1,2]".toByteArray())).forEach { cursor ->
            val error = assertFailsWith<InvalidInputException> {
                PageCursor.decode(cursor, AdminMessage.ADMIN_PAGE_CURSOR_INVALID, mapOf("adminCustomerId" to "CU-1"))
            }
            assertEquals(AdminMessage.ADMIN_PAGE_CURSOR_INVALID, error.serverMessage)
        }
    }
}
