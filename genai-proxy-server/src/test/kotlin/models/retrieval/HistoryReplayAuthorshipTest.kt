package com.genflowly.models.retrieval

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AttachmentRef
import com.genflowly.models.Message
import com.genflowly.service.ContextWindow
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * F-12 follow-up (UA-690): the history a turn sends replays someone else's
 * messages as the shared view shows them: their text and the kinds of their
 * sources, never their images, documents, tool calls, tool results or the
 * queries their tools ran. That holds for a share editor's turn and for a
 * fork made before forks were copied as the shared view, whose copies still
 * carry the original author's keys.
 */
class HistoryReplayAuthorshipTest {
    private val owner = "CU-OWNER"
    private val editor = "CU-EDITOR"

    private val sources = """[{"index":1,"title":"Endocrinology notes","url":"","origin":"knowledge"},{"index":2,"title":"ADA guide","url":"https://ada.example","origin":"web"}]"""
    private val activity = """[{"v":2,"at":20,"type":"step.end","id":"t1:1","kind":"tools","node":"t1","name":"Tools","calls":[{"id":"c1","seq":1,"name":"search_knowledge_base","args":{"query":"my A1c results"},"mode":"run","sources":[]}]}]"""

    private fun prompt(id: String, author: String, prev: String?) = Message(
        messageId = id, conversationId = "conv-1", text = "question $id", client = "REACT_APP", role = "user", customerId = author,
        sequence = 1, systemPrompt = "persona of $author", aiConfig = emptyList(), previousMessageId = prev,
        toolResultsJson = """[{"tool_call_id":"c0","content":"lab value 8.1 for $author"}]""",
        attachments = listOf(
            AttachmentRef("img-$id", "customers/$author/attachments/img-$id", "image/png", "scan.png"),
            AttachmentRef("pdf-$id", "customers/$author/attachments/pdf-$id", "application/pdf", "labs.pdf"),
        ),
    )

    private fun reply(id: String, author: String, prev: String) = Message(
        messageId = id, conversationId = "conv-1", text = "answer $id", client = "REACT_APP", role = "assistant", customerId = author,
        sequence = 2, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-4o")), previousMessageId = prev,
        toolCallsJson = """[{"id":"c9","name":"send_email","args":{"to":"doctor@example.com"}}]""",
        webSourcesJson = sources, activityJson = activity,
        attachments = listOf(AttachmentRef("gen-$id", "customers/$author/attachments/gen-$id", "application/pdf", "summary.pdf")),
    )

    private fun thread(theirs: String, mine: String) =
        ContextWindow(listOf(prompt("u1", theirs, null), reply("a1", theirs, "u1"), prompt("u2", mine, "a1")))

    private fun assertForeign(message: ConversationMessage, author: String) {
        assertTrue(message.images.isEmpty())
        assertTrue(message.files.isEmpty())
        assertNull(message.toolCalls)
        assertNull(message.toolResults)
        assertTrue(message.toolsRun.all { it.query == null })
        assertFalse(author in Json.encodeToString(message))
        assertFalse("lab value" in Json.encodeToString(message))
    }

    @Test
    fun `an editor's turn sends the owner's messages as text, without their files, tool calls or results`() {
        val history = thread(theirs = owner, mine = editor).history(editor)

        assertEquals("question u1", history[0].content)
        assertForeign(history[0], owner)
        assertForeign(history[1], owner)
        assertEquals("", history[1].sources.first { it.index == 1 }.title)
        assertEquals("ADA guide", history[1].sources.first { it.index == 2 }.title)
        assertEquals(listOf("search_knowledge_base"), history[1].toolsRun.map { it.name })

        val own = history[2]
        assertEquals(listOf("customers/$editor/attachments/img-u2"), own.images.map { it.s3Key })
        assertEquals(listOf("customers/$editor/attachments/pdf-u2"), own.files.map { it.s3Key })
        assertTrue(own.toolResults != null)
    }

    @Test
    fun `a fork owner's turn sends the original author's copies the same way, whatever keys they still hold`() {
        val forker = "CU-FORKER"
        val history = thread(theirs = owner, mine = forker).history(forker)

        assertForeign(history[0], owner)
        assertForeign(history[1], owner)
        assertTrue(history[2].images.isNotEmpty())
    }

    @Test
    fun `the author's own turn sends their messages whole`() {
        val history = thread(theirs = owner, mine = owner).history(owner)

        assertEquals(listOf("customers/$owner/attachments/img-u1"), history[0].images.map { it.s3Key })
        assertTrue(history[0].toolResults != null)
        assertTrue(history[1].toolCalls != null)
        assertEquals("Endocrinology notes", history[1].sources.first { it.index == 1 }.title)
        assertEquals("my A1c results", history[1].toolsRun.single().query)
    }
}
