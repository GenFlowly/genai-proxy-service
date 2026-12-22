package com.genflowly.service

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.models.retrieval.parseRetrievalEvent
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ShareRepository
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The reply's source list is its one citation store: every entry says what it
 * is (`origin`) and, without a page, what to open instead (`ref`). The proxy
 * relays, stores and serves the list as the retrieval server wrote it, so no
 * hop may drop those keys.
 */
class MessageSourcesRoundTripTest {

    private val sourcesJson = """
        [{"index":1,"title":"Lisbon guide","url":"https://lisbon.example","origin":"web","favicon":"https://lisbon.example/f.ico"},
         {"index":2,"title":"Trip plan","url":"","origin":"knowledge","ref":{"type":"note","key":"note-1"}},
         {"index":3,"title":"Packing chat","url":"","origin":"knowledge","ref":{"type":"conversation","key":"conv-9","messageId":"msg-4"}},
         {"index":4,"title":"Booking.pdf","url":"","origin":"attachment","ref":{"type":"attachment","key":"att-1","page":3}},
         {"index":5,"title":"Rick Steves, Portugal, 2019","url":"","origin":"training"}]
    """.trimIndent()

    private val expected = Json.parseToJsonElement(sourcesJson)

    private fun assistant(conversationId: String = "conv-1") = Message(
        messageId = "a1", conversationId = conversationId, text = "Go in May [1][2][3][4][5].",
        client = "REACT_APP", role = "assistant", customerId = "cust-1", sequence = 2, systemPrompt = "",
        aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")), previousMessageId = "u1",
        webSourcesJson = sourcesJson,
    )

    @Test
    fun `the stream relay keeps every origin and ref`() {
        val chunk = parseRetrievalEvent(Json.parseToJsonElement("""{"web_sources":$sourcesJson}""").jsonObject)
        assertTrue(chunk is StreamChunk.WebSources)
        assertEquals(expected, Json.parseToJsonElement(chunk.json))
    }

    @Test
    fun `the repository stores and reads back the whole list`() = runTest {
        val ddb = mockk<DynamoDbClient>()
        val repository = ConversationRepository(ddb, mockk<KLogger>(relaxed = true), mockk(relaxed = true))
        val put = slot<PutItemRequest>()
        every { ddb.putItem(capture(put)) } returns PutItemResponse.builder().build()
        every { ddb.getItem(any<GetItemRequest>()) } answers {
            GetItemResponse.builder().item(put.captured.item()).build()
        }

        repository.createMessage(assistant())
        val read = repository.getMessage("conv-1", "a1")

        assertEquals(expected, Json.parseToJsonElement(read!!.webSourcesJson!!))
    }

    @Test
    fun `the conversation api serves the whole list`() = runTest {
        val conversationRepo = mockk<ConversationRepository>(relaxed = true)
        val shareRepo = mockk<ShareRepository>(relaxed = true)
        val profileRepo = mockk<CustomerProfileRepository>(relaxed = true)
        val service = ConversationService(
            conversationRepo, shareRepo, profileRepo, mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList())
        )
        val user = Message(
            messageId = "u1", conversationId = "conv-1", text = "When should I go?", client = "REACT_APP",
            role = "user", customerId = "cust-1", sequence = 1, systemPrompt = "", aiConfig = emptyList(),
            previousMessageId = null,
        )
        coEvery { conversationRepo.getConversationById("conv-1") } returns
            Conversation(conversationId = "conv-1", customerId = "cust-1", client = "REACT_APP")
        coEvery { conversationRepo.getMessagesForConversation("conv-1") } returns listOf(user, assistant())
        coEvery { shareRepo.getConversationShare(any(), any()) } returns null
        coEvery { profileRepo.getCustomerProfileByCustomerId(any()) } returns null

        val reply = service.getConversationHistory("conv-1", "cust-1").promptAndResponseList[0].responses!![0]

        assertEquals(expected, reply.webSources)
    }
}
