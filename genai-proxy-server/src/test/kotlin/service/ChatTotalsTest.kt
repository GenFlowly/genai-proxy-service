package com.genflowly.service

import com.genflowly.models.ModelCostShare
import com.genflowly.repository.MessageHead
import com.genflowly.repository.ReplyUsage
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.serialization.json.Json

class ChatTotalsTest {
    private val authors = listOf("CU-ada", "CU-eve", "CU-bob")

    /** A chat of [turns] turns by several people, with several replies, models and instructions, and now and then a reply that reported nothing. */
    private fun chat(turns: Int, random: Random): List<MessageHead> {
        val heads = mutableListOf<MessageHead>()
        fun add(role: String, author: String, previous: String?, instruction: String? = null, usage: ReplyUsage? = null) = MessageHead(
            "m${heads.size}", heads.size, "2027-01-01T00:00:00Z", role, author, previous, instruction, instruction?.let { "2" }, usage, usage?.vendor,
        ).also { heads += it }
        add("assistant", authors[1], null, usage = usage(random))
        repeat(turns) {
            val author = authors[if (it < 5) 0 else random.nextInt(authors.size)]
            val prompt = add("user", author, heads.lastOrNull()?.messageId, instruction = if (random.nextInt(4) == 0) "INS-${random.nextInt(9)}" else null)
            repeat(1 + random.nextInt(3)) { add("assistant", author, prompt.messageId, usage = usage(random)) }
        }
        return heads
    }

    private fun usage(random: Random): ReplyUsage {
        val vendor = listOf("OPENAI", "ANTHROPIC", "XAI")[random.nextInt(3)]
        if (random.nextInt(8) == 0) return ReplyUsage(vendor, null, null, null, null, null, null, null, emptyList())
        // Together they pass what an Int holds.
        val input = 50_000_000 + random.nextInt(1_000)
        val shares = if (random.nextInt(4) != 0) emptyList() else listOf("OPENAI", vendor).distinct().map {
            ModelCostShare(aiVendor = it, model = "m", inputTokens = input / 2, outputTokens = 5, tokensReadFromCache = 1, costUsd = 0.0000123)
        }
        return ReplyUsage(vendor, input, 10, input + 10, 2, 3, if (random.nextInt(6) == 0) null else random.nextInt(1_000) / 1e6, 0.000001, shares)
    }

    private fun map(heads: List<MessageHead>) = ChatMap(heads) { _, _ -> false }

    @Test
    fun `totals saved step by step say what the whole chat says, wherever they end`() {
        val random = Random(7)
        repeat(20) {
            val heads = chat(200, random)
            val whole = map(heads)
            var saved: ChatTotals? = null
            var from = 0
            while (from < 190) {
                val window = if (from == 0) heads else heads.drop(heads.indexOf(whole.turns[from].prompt))
                val rest = map(window)
                val end = 1 + random.nextInt(199 - from)
                saved = Json.decodeFromString<ChatTotals>(Json.encodeToString(ChatTotals.serializer(), ChatTotals.of(saved, window, rest.turns, end)))
                from += end

                assertEquals(whole.turns[from].prompt.messageId to from, saved.startId to saved.turns)
                assertEquals(whole.aliases, com.genflowly.utils.SharedMessageView.aliases(saved.authors + heads.map { it.author }))
                for (author in authors) {
                    val theirs = map(heads.map { if (it.author == author) it else it.withoutUsage() })
                    val totals = saved.byAuthor[author] ?: AuthorTotals()
                    assertEquals(theirs.usageBefore(from, author).sortedBy { it.aiVendor }, totals.byModel.sortedBy { it.aiVendor })
                    assertEquals(theirs.instructionBefore(from, author), totals.instruction)
                    val later = map(theirs.turns.drop(from).flatMap { it.messages }).vendorTotals(author)
                    assertEquals(theirs.vendorTotals(author).sortedBy { it.aiVendor }, ChatTotals.plus(totals.replies, later).sortedBy { it.aiVendor })
                }
            }
        }
    }
}
