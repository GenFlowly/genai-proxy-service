package com.genflowly.models.retrieval

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.service.BranchTurn
import com.genflowly.service.FoldInput
import com.genflowly.utils.ActivityFixtures
import com.genflowly.utils.HeapWeight
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** A thread keeps of a stored reply's logs only what the model is told of them, and tells it the same (UA-799). */
class ThreadMessageTest {

    private val author = "CU-ada"

    private fun reply(activityJson: String?, webSourcesJson: String?) = Message(
        messageId = "a1", conversationId = "c", text = "It rains [1].", client = "REACT_APP", role = "assistant", customerId = author, systemPrompt = "",
        aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")), previousMessageId = "u1", activityJson = activityJson, webSourcesJson = webSourcesJson,
        toolCallsJson = """[{"id":"t1","name":"look_up","args":{"q":"rain"}}]""",
    )

    private val sources = """[{"index":1,"title":"Rain","url":"https://rain.example/","origin":"web","favicon":"f","content":"long text"},""" +
        """{"index":2,"title":"My note","url":"","origin":"knowledge","ref":{"type":"note","key":"KNOW#1"}},"odd",{"title":"No number"}]"""
    private val replies = ActivityFixtures.all.map { it.name to reply(it.activityJson, it.webSourcesJson ?: sources) } +
        listOf("none" to reply(null, null), "not JSON" to reply("{oops", "[1,"), "not a list" to reply("{}", "{}"), "sources" to reply("[]", sources))

    @Test
    fun `the model is told the same of a cut reply, whoever's turn it is`() {
        for ((name, stored) in replies) for (viewer in listOf(author, "CU-other", null))
            assertEquals(stored.toConversationMessage(viewer), stored.forThread().toConversationMessage(viewer), "$name for $viewer")
        assertTrue(replies.count { (_, stored) -> stored.forThread().toConversationMessage(author).toolsRun.orEmpty().isNotEmpty() } > 5, "the fixtures ran tools")
    }

    @Test
    fun `a snapshot folds the same turn from it`() {
        for ((name, stored) in replies) {
            fun fold(reply: Message) = FoldInput.render(listOf(BranchTurn(1, listOf(reply))), rebuild = false, recent = 3)
            assertEquals(fold(stored), fold(stored.forThread()), name)
        }
    }

    @Test
    fun `a research turn's logs keep a small part of their size`() {
        val six = reply(ActivityFixtures.activity("completed_six_searches", 4), null)
        val cut = six.forThread()
        assertTrue(cut.activityJson!!.length < six.activityJson!!.length / 8, "${cut.activityJson!!.length} of ${six.activityJson!!.length}")
        assertTrue(HeapWeight.ofThread(listOf(cut)) < HeapWeight.ofThread(listOf(six)) / 6)
        assertTrue(HeapWeight.ofThread(listOf(cut)) > HeapWeight.ofThread(listOf(six.copy(activityJson = null))), "what is left is counted")
        assertNull(reply("{oops", null).forThread().activityJson)
    }
}
