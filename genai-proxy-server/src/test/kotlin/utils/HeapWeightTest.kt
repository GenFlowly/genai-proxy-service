package com.genflowly.utils

import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.heap.Content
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
    fun `a JSON log costs the objects it parses into, and only a log does`() {
        val dense = "[" + "0,".repeat(50_000) + "0]"
        // Measured: 2.73 MB of this took 102 MiB, 39 bytes a character.
        assertTrue(weight("activityJson", dense) in 39.0..60.0, "${weight("activityJson", dense)}")
        assertTrue(weight("text", dense) < 3.0)
        val objects = "[" + "{},".repeat(50_000) + "{}]"
        assertTrue(weight("activityJson", objects) > 80.0)
    }

    @Test
    fun `punctuation inside a log's strings is text`() {
        val prose = "a, b: {c} [d] \\\" e, ".repeat(5_000)
        assertTrue(weight("activityJson", "[\"$prose\"]") < 4.0, "${weight("activityJson", "[\"$prose\"]")}")
    }

    @Test
    fun `a conversation that still takes turns can always be opened`() {
        val limits = ConversationLimits()
        for ((attribute, content) in listOf("text" to Content.TEXT, "text" to Content.LATIN, "activityJson" to Content.LOG)) {
            val value = content.make(200_000)
            val weight = HeapWeight.ofRow(row(attribute, value)).toDouble() / value.toByteArray().size * limits.storedBytes
            assertTrue(weight < limits.readHeapBytes, "$content: ${weight / 1024 / 1024} MiB")
        }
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
