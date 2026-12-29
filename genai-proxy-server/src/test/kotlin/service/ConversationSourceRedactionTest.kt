package com.genflowly.service

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.GenerateTextResponse
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.utils.MemoryRedaction
import com.genflowly.utils.SourceRedaction
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Knowledge privacy on shared conversations: a reply's sources can name the
 * turn author's notes, conversations, emails and attachments. Only that author
 * gets them whole; every other viewer (the owner reading a recipient's turn, a
 * direct share recipient, a signed-in public-link visitor, a logged-out
 * reader) gets each such source's number and kind, in the reply's source list
 * and in the activity log's tool calls. Web pages and training citations stay
 * whole for everyone.
 */
class ConversationSourceRedactionTest {

    private val conv = "conv-1"
    private val owner = "cust-owner"

    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val shareRepo = mockk<ShareRepository>(relaxed = true)
    private val customerProfileRepo = mockk<CustomerProfileRepository>(relaxed = true)
    private val service = ConversationService(conversationRepo, shareRepo, customerProfileRepo, mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))

    private val webSourcesJson = """
        [
          {"index":1,"title":"Paris travel guide","url":"https://travel.example/paris","origin":"web","favicon":"https://travel.example/icon.png"},
          {"index":2,"title":"Salary negotiation notes","url":"","origin":"knowledge","ref":{"type":"note","key":"note-9"}},
          {"index":3,"title":"Divorce lawyer call","url":"","origin":"knowledge","ref":{"type":"conversation","key":"conv-7","messageId":"msg-3"}},
          {"index":4,"title":"Re: Offer letter","url":"","origin":"knowledge","ref":{"type":"email","key":"email-2"},"content":"We are pleased to offer"},
          {"index":5,"title":"medical-report.pdf","url":"","origin":"attachment","ref":{"type":"attachment","key":"att-1","page":2}},
          {"index":6,"title":"Eiffel Tower, built 1889","url":"","origin":"training"},
          {"index":7,"title":"Louvre hours","url":"https://louvre.example/hours"}
        ]
    """.trimIndent()

    private val activityJson = """
        [
          {"v":2,"at":0,"type":"turn.start"},
          {"v":2,"at":100,"type":"step.start","id":"t1:1","kind":"tools","node":"t1","name":"Tools"},
          {"v":2,"at":900,"type":"step.end","id":"t1:1","kind":"tools","node":"t1","name":"Tools","duration_ms":800,
           "calls":[
             {"id":"c1","seq":1,"name":"web_search","args":{"query":"paris"},"mode":"run","result_count":1,
              "result_excerpt":"Web results for paris",
              "sources":[{"index":1,"title":"Paris travel guide","url":"https://travel.example/paris","origin":"web"}]},
             {"id":"c2","seq":2,"name":"search_knowledge_base","args":{"query":"salary"},"mode":"run","result_count":2,
              "result_excerpt":"Knowledge base results for 'salary'",
              "sources":[{"index":2,"title":"Salary negotiation notes","url":"","origin":"knowledge","ref":{"type":"note","key":"note-9"}},
                         {"index":3,"title":"Divorce lawyer call","url":"","origin":"knowledge","ref":{"type":"conversation","key":"conv-7","messageId":"msg-3"}}]},
             {"id":"c3","seq":3,"name":"search_knowledge_base","args":{"query":"offer"},"mode":"run","result_count":0,
              "result_excerpt":"[1] Re: Offer letter (similarity 0.81)\nWe are pleased to offer"}
           ]},
          {"v":2,"at":1000,"type":"turn.end","duration_ms":1000,"outcome":"completed","cited":[1,2,3]}
        ]
    """.trimIndent()

    private val privateTexts = listOf(
        "Salary negotiation", "Divorce lawyer", "Offer letter", "pleased to offer",
        "medical-report", "note-9", "conv-7", "msg-3", "email-2", "att-1",
    )

    private fun userMsg(id: String, seq: Int, author: String = owner) = Message(
        messageId = id, conversationId = conv, text = "hello", client = "REACT_APP", role = "user",
        customerId = author, sequence = seq, systemPrompt = "", aiConfig = emptyList(),
        previousMessageId = null
    )

    private fun assistantMsg(id: String, seq: Int, prev: String, author: String = owner) = Message(
        messageId = id, conversationId = conv, text = "hi [1][2]", client = "REACT_APP", role = "assistant",
        customerId = author, sequence = seq, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")),
        previousMessageId = prev, activityJson = activityJson, webSourcesJson = webSourcesJson
    )

    private fun stubConversation(messages: List<Message>) {
        coEvery { conversationRepo.getConversationById(conv, any()) } returns
            Conversation(conversationId = conv, customerId = owner, client = "REACT_APP")
        conversationRepo.opens(conv, messages)
        coEvery { conversationRepo.getConversationTitle(conv, owner) } returns "My chat"
        coEvery { shareRepo.getConversationShare(any(), any()) } returns null
        coEvery { customerProfileRepo.getCustomerProfileByCustomerId(any()) } returns null
    }

    private suspend fun fetchResponseAs(viewer: String): GenerateTextResponse =
        service.getConversationHistory(conv, viewer).promptAndResponseList[0].responses!![0]

    private fun JsonObject.str(key: String) = this[key]?.jsonPrimitive?.content

    private fun sources(resp: GenerateTextResponse): List<JsonObject> =
        resp.webSources.asRead()!!.jsonArray.map { it.jsonObject }

    private fun calls(resp: GenerateTextResponse): List<JsonObject> =
        resp.activity.asRead()!!.jsonArray.map { it.jsonObject }
            .first { it.str("type") == "step.end" && it.str("kind") == "tools" }["calls"]!!.jsonArray
            .map { it.jsonObject }

    private fun assertAuthorView(resp: GenerateTextResponse) {
        assertEquals(Json.parseToJsonElement(webSourcesJson), resp.webSources.asRead())
        assertEquals(Json.parseToJsonElement(activityJson), resp.activity.asRead())
    }

    private fun assertKindsOnly(resp: GenerateTextResponse) {
        val list = sources(resp)
        assertEquals((1..7).map { it.toString() }, list.map { it.str("index") })
        // A private source keeps what it is and nothing that names it.
        for (i in listOf(1, 2, 3, 4)) {
            val source = list[i]
            assertEquals(setOf("index", "title", "url", "origin"), source.keys)
            assertEquals("", source.str("title"))
            assertEquals("", source.str("url"))
        }
        assertEquals(listOf("knowledge", "knowledge", "knowledge", "attachment"), list.subList(1, 5).map { it.str("origin") })
        // Pages and training citations are public.
        val original = Json.parseToJsonElement(webSourcesJson).jsonArray
        assertEquals(original[0], list[0])
        assertEquals(original[5], list[5])
        assertEquals(original[6], list[6])

        val (web, knowledge, oldKnowledge) = calls(resp)
        assertEquals("Paris travel guide", web["sources"]!!.jsonArray[0].jsonObject.str("title"))
        assertEquals("Web results for paris", web.str("result_excerpt"))
        assertFalse("result_excerpt" in knowledge)
        assertEquals("2", knowledge.str("result_count"))
        assertEquals(
            listOf("""{"index":2,"title":"","url":"","origin":"knowledge"}""", """{"index":3,"title":"","url":"","origin":"knowledge"}"""),
            knowledge["sources"]!!.jsonArray.map { it.toString() }
        )
        assertFalse("result_excerpt" in oldKnowledge)

        val served = resp.webSources.toString() + resp.activity.toString()
        for (text in privateTexts) assertFalse(served.contains(text), "leaked $text")
    }

    @Test
    fun `the author sees every source whole`() = runTest {
        stubConversation(listOf(userMsg("u1", 1), assistantMsg("a1", 2, prev = "u1")))
        assertAuthorView(fetchResponseAs(owner))
    }

    @Test
    fun `a logged-out reader sees only what each private source is`() = runTest {
        stubConversation(listOf(userMsg("u1", 1), assistantMsg("a1", 2, prev = "u1")))
        coEvery { shareRepo.getConversationShare(conv, "PUBLIC") } returns ShareRole.VIEW
        assertKindsOnly(fetchResponseAs("PUBLIC"))
    }

    @Test
    fun `a signed-in public-link visitor sees only what each private source is`() = runTest {
        stubConversation(listOf(userMsg("u1", 1), assistantMsg("a1", 2, prev = "u1")))
        coEvery { shareRepo.getConversationShare(conv, "PUBLIC") } returns ShareRole.VIEW
        assertKindsOnly(fetchResponseAs("cust-stranger"))
    }

    @Test
    fun `a direct share recipient sees only what each private source is`() = runTest {
        stubConversation(listOf(userMsg("u1", 1), assistantMsg("a1", 2, prev = "u1")))
        coEvery { shareRepo.getConversationShare(conv, "cust-viewer") } returns ShareRole.EDIT
        assertKindsOnly(fetchResponseAs("cust-viewer"))
    }

    @Test
    fun `the owner sees only kinds on a turn a share recipient wrote - sources follow the author`() = runTest {
        stubConversation(listOf(
            userMsg("u1", 1, author = "cust-editor"),
            assistantMsg("a1", 2, prev = "u1", author = "cust-editor")
        ))
        coEvery { shareRepo.getConversationShare(conv, "cust-editor") } returns ShareRole.EDIT

        assertKindsOnly(fetchResponseAs(owner))
        assertAuthorView(fetchResponseAs("cust-editor"))
    }

    @Test
    fun `live source and activity frames are redacted the same way, and garbage is dropped`() {
        val ws = SourceRedaction.redactSourcesJson(webSourcesJson)!!
        for (text in privateTexts) assertFalse(ws.contains(text), "leaked $text")
        assertTrue(ws.contains("https://travel.example/paris") && ws.contains("Eiffel Tower, built 1889"))
        assertNull(SourceRedaction.redactSourcesJson("not json {"))
        assertEquals("{}", SourceRedaction.redactSourcesJson("{}"))

        val toolsEnd = Json.parseToJsonElement(activityJson).jsonArray[2].toString()
        val redacted = MemoryRedaction.redactActivityEventJson(toolsEnd)!!
        for (text in privateTexts) assertFalse(redacted.contains(text), "leaked $text")
        assertTrue(redacted.contains("Paris travel guide") && redacted.contains("\"query\":\"salary\""))
    }
}
