package com.genflowly.service

import com.genflowly.models.SnapshotSize
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * The snapshot document the CONTEXT_SNAPSHOT agent returns is validated
 * (known turns only, word limits, a line for every folded turn), trimmed
 * deterministically to the size setting, and rendered to the same bytes
 * every time.
 */
class ContextSnapshotDocTest {

    private val medium = SnapshotCaps.of(SnapshotSize.MEDIUM)

    private fun words(n: Int, word: String = "word") = List(n) { word }.joinToString(" ")

    @Test
    fun `caps scale with the size setting`() {
        assertEquals(15, medium.decisions)
        assertEquals(40, medium.facts)
        assertEquals(80, medium.goalWords)
        assertEquals(3000, medium.hardCapTokens)
        val small = SnapshotCaps.of(SnapshotSize.SMALL)
        assertEquals(24, small.facts)
        assertEquals(1800, small.hardCapTokens)
        val large = SnapshotCaps.of(SnapshotSize.LARGE)
        assertEquals(60, large.facts)
        assertEquals(4500, large.hardCapTokens)
    }

    @Test
    fun `items naming a turn the snapshot does not cover are dropped`() {
        val doc = SnapshotDoc(
            goal = "Plan a trip",
            facts = listOf(SnapshotItem("Budget is 2000 EUR", 2), SnapshotItem("Invented", 9), SnapshotItem("Zero", 0), SnapshotItem(" ", 1)),
            timeline = listOf(SnapshotTimelineLine(1, null, "asked about Lisbon"), SnapshotTimelineLine(7, null, "future")),
        )
        val clean = SnapshotValidator.sanitize(doc, medium, firstTurn = 1, lastTurn = 3)
        assertEquals(listOf(SnapshotItem("Budget is 2000 EUR", 2)), clean.facts)
        assertEquals(listOf(1), clean.timeline.map { it.t })
    }

    @Test
    fun `a folded turn without a timeline line gets one from its user message`() {
        val doc = SnapshotDoc(goal = "g", timeline = listOf(SnapshotTimelineLine(4, null, "T4: compared hotels")))
        val clean = SnapshotValidator.sanitize(
            doc, medium, 1, 6,
            fallbackLines = mapOf(4 to "User asked: ignored", 5 to "User asked: book the second one", 6 to "User asked: add dinner"),
        )
        assertEquals(listOf(4, 5, 6), clean.timeline.map { it.t })
        assertEquals("compared hotels", clean.timeline[0].line)
        assertEquals("User asked: book the second one", clean.timeline[1].line)
    }

    @Test
    fun `texts are cut to their word limits and repeats dropped`() {
        val doc = SnapshotDoc(
            goal = words(200),
            decisions = listOf(SnapshotItem(words(60, "x"), 1), SnapshotItem("Same", 1), SnapshotItem("same", 2)),
            timeline = listOf(SnapshotTimelineLine(1, null, words(40))),
        )
        val clean = SnapshotValidator.sanitize(doc, medium, 1, 2)
        assertEquals(80, clean.goal.removeSuffix("…").split(' ').size)
        assertEquals(40, clean.decisions[0].text.removeSuffix("…").split(' ').size)
        assertEquals(2, clean.decisions.size)
        assertEquals(25, clean.timeline[0].line.removeSuffix("…").split(' ').size)
    }

    @Test
    fun `a document with neither goal nor timeline is refused`() {
        assertFailsWith<IllegalStateException> {
            SnapshotValidator.sanitize(SnapshotDoc(facts = listOf(SnapshotItem("a", 1))), medium, 1, 1)
        }
    }

    @Test
    fun `sections over their count cap keep the newest items`() {
        val doc = SnapshotDoc(
            goal = "g",
            open = (1..14).map { SnapshotItem("question $it", it) },
            timeline = (1..40).map { SnapshotTimelineLine(it, null, "line $it") },
        )
        val trimmed = SnapshotTrimmer.trim(doc, medium)
        assertEquals((5..14).toList(), trimmed.open.map { it.t })
        assertEquals(30, trimmed.timeline.size)
        assertEquals(40, trimmed.timeline.last().t)
        val first = trimmed.timeline.first()
        assertEquals(1, first.t)
        assertEquals(11, first.through)
    }

    @Test
    fun `over the hard cap the timeline merges first, then the oldest facts go`() {
        val small = SnapshotCaps.of(SnapshotSize.SMALL)
        val doc = SnapshotDoc(
            goal = "Write the report",
            facts = (1..24).map { SnapshotItem("${words(50, "fact$it")} end", it) },
            timeline = (1..18).map { SnapshotTimelineLine(it, null, words(24, "turn$it")) },
        )
        val trimmed = SnapshotTrimmer.trim(doc, small)
        assertTrue(SnapshotTrimmer.tokensOf(trimmed) <= small.hardCapTokens, "${SnapshotTrimmer.tokensOf(trimmed)}")
        assertEquals(2, trimmed.timeline.size, "the timeline merges down before any fact goes")
        assertEquals(24, trimmed.facts.last().t, "the newest fact stays")
        assertTrue(trimmed.facts.first().t > 1, "the oldest facts went")
        assertEquals(trimmed, SnapshotTrimmer.trim(doc, small), "the same document trims the same way")
    }

    @Test
    fun `the block renders every section with turn tags and the verbatim boundary`() {
        val doc = SnapshotDoc(
            goal = "Plan a trip to Lisbon",
            decisions = listOf(SnapshotItem("Fly on Friday", 3)),
            facts = listOf(SnapshotItem("Budget is 2000 EUR", 2)),
            open = listOf(SnapshotItem("Which hotel?", 11)),
            attachments = listOf(SnapshotAttachment("att-1", "report.pdf", "pdf", 1, "40 pages; read 1–5")),
            sources = listOf(SnapshotSource(1, "web", "Visit Lisbon", "https://example.org", 4)),
            conventions = listOf(SnapshotItem("Answer in German", 1)),
            timeline = listOf(SnapshotTimelineLine(1, 8, "planning"), SnapshotTimelineLine(9, null, "asked about trams")),
        )
        val block = SnapshotRenderer.render(doc, 12, 13)
        assertEquals(
            """
            <conversation_snapshot turns="1–12">
            Goal: Plan a trip to Lisbon
            Decisions:
            - (T3) Fly on Friday
            Facts:
            - (T2) Budget is 2000 EUR
            Open questions:
            - (T11) Which hotel?
            Attachments: report.pdf (T1; 40 pages; read 1–5)
            Sources: [1] Visit Lisbon — https://example.org (T4)
            Conventions: Answer in German (T1)
            Turn by turn:
            T1–T8: planning
            T9: asked about trams
            Turns 13 onward follow verbatim; the turns before are only summarized here.
            To quote or check an earlier turn word for word (the first message is T1), call read_conversation_turn(t).
            Search earlier exchanges: search_knowledge_base(scope="this_conversation").
            </conversation_snapshot>
            """.trimIndent(),
            block
        )
        assertEquals(block, SnapshotRenderer.render(doc.copy(), 12, 13))
    }

    @Test
    fun `empty sections are left out`() {
        val block = SnapshotRenderer.render(SnapshotDoc(goal = "g"), 3, 4)
        assertEquals(
            "<conversation_snapshot turns=\"1–3\">\nGoal: g\n" +
                "Turns 4 onward follow verbatim; the turns before are only summarized here.\n" +
                "To quote or check an earlier turn word for word (the first message is T1), call read_conversation_turn(t).\n" +
                "Search earlier exchanges: search_knowledge_base(scope=\"this_conversation\").\n</conversation_snapshot>",
            block
        )
    }
}
