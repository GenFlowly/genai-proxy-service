package com.genflowly.models.retrieval

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AttachmentRef
import com.genflowly.models.Message
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * A replayed past reply ends with what it cited, made and ran, built by the retrieval server
 * from parts the proxy sends with each history message: the stored source list cut to number,
 * title, url and kind; the names of the files its tools produced; and the tool calls its
 * activity log records, with their queries. A user turn, or a reply that did none of it,
 * carries nothing extra.
 */
class HistoryReplayPartsTest {

    private val sourcesJson = """
        [{"index":1,"title":"Lisbon guide","url":"https://lisbon.example","origin":"web","content":"long snippet","favicon":"https://lisbon.example/f.ico"},
         {"index":2,"title":"Trip plan","url":"","origin":"knowledge","ref":{"type":"note","key":"note-1"}},
         {"index":3,"title":"Steves, Portugal, 2019","url":"","origin":"training"},
         {"title":"no index"}]
    """.trimIndent()

    private val activityJson = """
        [{"v":2,"at":0,"type":"turn.start"},
         {"v":2,"at":10,"type":"step.end","id":"g1:1","kind":"llm","node":"g1","name":"Agent","outcome":"tool_calls",
          "tool_calls":[{"id":"c1","name":"web_search","args":{"query":"ignored: the llm step's own list"}}]},
         {"v":2,"at":20,"type":"step.end","id":"t1:1","kind":"tools","node":"t1","name":"Tools","calls":[
           {"id":"c1","seq":1,"name":"web_search","args":{"query":"lisbon weather may"},"mode":"run","sources":[]},
           {"id":"c2","seq":2,"name":"search_knowledge_base","args":{"query":"trip plan"},"mode":"note","sources":[]},
           {"id":"c3","seq":3,"name":"web_search","args":{"query":"over budget"},"mode":"skip","sources":[]},
           {"id":"c4","seq":4,"name":"web_search","args":{"query":"denied"},"mode":"exhausted","sources":[]}]},
         {"v":2,"at":30,"type":"step.end","id":"t1:2","kind":"tools","node":"t1","name":"Tools","calls":[
           {"id":"c5","seq":1,"name":"generate_pdf","args":{"title":"Itinerary"},"mode":"run","sources":[]}]},
         {"v":2,"at":40,"type":"turn.end","outcome":"completed"}]
    """.trimIndent()

    private fun message(role: String, text: String = "Go in May [1][2][3].", sources: String? = sourcesJson,
                        activity: String? = activityJson, attachments: List<AttachmentRef> = emptyList()) = Message(
        messageId = "m-$role", conversationId = "conv-1", text = text, client = "REACT_APP", role = role,
        customerId = "cust-1", sequence = 1, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")),
        previousMessageId = null, webSourcesJson = sources, activityJson = activity, attachments = attachments,
    )

    private val itinerary = AttachmentRef(
        attachmentId = "a1", s3Key = "customers/c/attachments/a1", mediaType = "application/pdf", filename = "itinerary.pdf",
    )

    @Test
    fun `an assistant turn carries its sources, files and tool calls`() {
        val turn = message("assistant", attachments = listOf(itinerary)).toConversationMessage()

        assertEquals(
            listOf(
                HistorySource(1, "Lisbon guide", "https://lisbon.example", "web"),
                HistorySource(2, "Trip plan", "", "knowledge"),
                HistorySource(3, "Steves, Portugal, 2019", "", "training"),
            ),
            turn.sources,
        )
        assertEquals(listOf("itinerary.pdf"), turn.fileNames)
        assertEquals(
            listOf(
                HistoryToolCall("web_search", "lisbon weather may"),
                HistoryToolCall("search_knowledge_base", "trip plan"),
                HistoryToolCall("generate_pdf"),
            ),
            turn.toolsRun,
        )
    }

    @Test
    fun `a reply another customer wrote replays its knowledge sources by kind only`() {
        val reply = message("assistant")

        assertEquals(
            listOf(
                HistorySource(1, "Lisbon guide", "https://lisbon.example", "web"),
                HistorySource(2, "", "", "knowledge"),
                HistorySource(3, "Steves, Portugal, 2019", "", "training"),
            ),
            reply.toConversationMessage(viewer = "cust-2").sources,
        )
        assertEquals("Trip plan", reply.toConversationMessage(viewer = "cust-1").sources[1].title)
    }

    @Test
    fun `the parts go to the retrieval server under their snake case names`() {
        val wire = Json.parseToJsonElement(
            Json.encodeToString(message("assistant", attachments = listOf(itinerary)).toConversationMessage())
        ).jsonObject

        assertTrue("sources" in wire && "file_names" in wire && "tools_run" in wire)
        assertFalse(wire.toString().contains("long snippet"))
        assertFalse(wire.toString().contains("note-1"))
    }

    @Test
    fun `a user turn and a reply that cited, made and ran nothing carry nothing extra`() {
        val user = message("user", attachments = listOf(itinerary)).toConversationMessage()
        val plain = message("assistant", text = "Hello!", sources = null, activity = null).toConversationMessage()

        for (turn in listOf(user, plain)) {
            assertEquals(emptyList(), turn.sources)
            assertEquals(emptyList(), turn.fileNames)
            assertEquals(emptyList(), turn.toolsRun)
        }
        val wire = Json.parseToJsonElement(Json.encodeToString(plain)).jsonObject
        assertFalse("sources" in wire || "file_names" in wire || "tools_run" in wire)
    }

    @Test
    fun `malformed stored fields give empty parts`() {
        assertEquals(emptyList(), historySources("not json"))
        assertEquals(emptyList(), historySources("""{"index":1}"""))
        assertEquals(emptyList(), historyToolCalls("[1,2"))
        assertEquals(emptyList(), historyToolCalls("""[{"type":"step.end","kind":"tools","calls":"oops"}]"""))
    }
}
