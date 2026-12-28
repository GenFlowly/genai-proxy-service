package com.genflowly.utils

import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.models.Message
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/** The estimate against what `heap/HeapProbe` measured of the real route: the live peak of one read, by kind of content (UA-799). */
class HeapWeightTest {

    private fun row(name: String, text: String) = mapOf(name to AttributeValue.fromS(text))
    private fun weight(name: String, text: String) = HeapWeight.ofRow(row(name, text)).toDouble() / text.length

    @Test
    fun `text costs its characters as held and as written`() {
        assertEquals(200L, HeapWeight.ofText("a".repeat(100), parsed = false), "Latin: one byte held, one written")
        assertEquals(500L, HeapWeight.ofText("—".repeat(100), parsed = false), "two held, three written")
        assertEquals(202L + 103, HeapWeight.ofText("a".repeat(100) + "—", parsed = false), "one wide character widens the whole string")
        assertEquals(700L, HeapWeight.ofText("\u0001".repeat(100), parsed = false), "a control character is written as six")
        assertEquals(300L, HeapWeight.ofText("\"".repeat(100), parsed = false))
    }

    @Test
    fun `text that is parsed costs its objects too, but for the punctuation inside its strings`() {
        val dense = "[" + "0,".repeat(50_000) + "0]"
        // Measured: 2.73 MB of this took 102 MiB, 39 bytes a character.
        assertTrue(HeapWeight.ofText(dense, parsed = true).toDouble() / dense.length in 39.0..60.0)
        assertTrue(HeapWeight.ofText("[" + "{},".repeat(50_000) + "{}]", parsed = true) > 80 * 150_000)
        val prose = "[\"" + "a, b: {c} [d] \\\" e, ".repeat(5_000) + "\"]"
        assertTrue(HeapWeight.ofText(prose, parsed = true).toDouble() / prose.length < 4.0)
    }

    private fun message(text: String = "", activityJson: String? = null) = Message(
        messageId = "m", conversationId = "c", text = text, client = "REACT_APP", role = "assistant", customerId = "CU-1", systemPrompt = "",
        aiConfig = emptyList(), previousMessageId = null, activityJson = activityJson,
    )

    @Test
    fun `a stored log costs its text, since nothing that is kept holds its objects`() {
        val dense = "[" + "0,".repeat(50_000) + "0]"
        assertTrue(weight("activityJson", dense) < 3.0)
        assertTrue(HeapWeight.ofOpened(message(activityJson = dense)) < 3 * dense.length)
        for (fixture in ActivityFixtures.all) {
            val rewritten = StoredJson.rewritten(fixture.activityJson, StoredTextScrub::activity)!!
            val opened = HeapWeight.ofOpened(message(activityJson = rewritten)) - HeapWeight.ofOpened(message())
            assertTrue(opened < 4 * fixture.activityJson.length, "${fixture.name}: $opened of ${fixture.activityJson.length}")
        }
    }

    @Test
    fun `a conversation that takes a turn weighs at most three quarters of what may be opened`() {
        for (limits in listOf(ConversationLimits(), ConversationLimits(readHeapBytes = 1 shl 20), ConversationLimits(storedBytes = 1L shl 40)))
            assertTrue(limits.turnBytes * HeapWeight.OPENED_PER_STORED_BYTE <= limits.readHeapBytes * 3 / 4, "$limits")
        val limits = ConversationLimits()
        assertEquals(limits.storedBytes, limits.turnBytes, "the default isn't lowered by the rule")
        assertEquals(1000L, ConversationLimits(storedBytes = 1000).turnBytes)
        assertTrue(limits.readHeapBytes + ConversationReads.PAGE_HEAP_BYTES <= limits.clientBudgetBytes, "one client's share fits the largest")
        assertTrue(2 * limits.clientBudgetBytes <= limits.budgetBytes, "and the whole fits two, so public links leave room for a customer")
    }

    @Test
    fun `lists and maps count what is in them`() {
        val attachment = AttributeValue.fromM(mapOf("filename" to AttributeValue.fromS("a".repeat(1000))))
        val one = HeapWeight.ofRow(mapOf("attachments" to AttributeValue.fromL(listOf(attachment))))
        val hundred = HeapWeight.ofRow(mapOf("attachments" to AttributeValue.fromL(List(100) { attachment })))
        assertTrue(hundred - one >= 99 * 2000, "${hundred - one}")
    }
}
