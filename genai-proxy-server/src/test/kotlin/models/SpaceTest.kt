package com.genflowly.models

import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.api.ConversationSummary
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/** A space is chat or build on the wire, chat when absent, and refused as SPACE_INVALID otherwise. */
class SpaceTest {

    @Test
    fun `chat and build parse, and absent or blank is chat`() {
        assertEquals(Space.CHAT, Space.parse("chat"))
        assertEquals(Space.BUILD, Space.parse("build"))
        assertEquals(Space.CHAT, Space.parse(null))
        assertEquals(Space.CHAT, Space.parse(""))
    }

    @Test
    fun `anything else is refused with the space named`() {
        for (value in listOf("anything", "Build", "CHAT", " build")) {
            val e = assertFailsWith<InvalidInputException>(value) { Space.parse(value) }
            assertEquals(ConversationMessage.SPACE_INVALID, e.serverMessage)
            assertEquals(mapOf("space" to value), e.params)
        }
    }

    @Test
    fun `a stored row is build only when it says so`() {
        assertEquals(Space.BUILD, Space.ofStored("build"))
        assertEquals(Space.CHAT, Space.ofStored(null))
        assertEquals(Space.CHAT, Space.ofStored("chat"))
    }

    @Test
    fun `a summary always carries its space in lowercase`() {
        val json = Json { encodeDefaults = true }
        val chat = json.encodeToString(ConversationSummary("c1", null, null, null))
        val build = json.encodeToString(ConversationSummary("c2", null, null, null, space = Space.BUILD))

        assertTrue("\"space\":\"chat\"" in chat, chat)
        assertTrue("\"space\":\"build\"" in build, build)
    }
}
