package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.di.AppScope
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ContextSettings
import com.genflowly.models.Message
import com.genflowly.models.RequestType
import com.genflowly.models.ResolvedAgent
import com.genflowly.models.retrieval.forThread
import com.genflowly.repository.ContextSnapshot
import com.genflowly.repository.ContextSnapshotRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.MessageHead
import com.genflowly.repository.PendingSnapshot
import com.genflowly.repository.TurnIds
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The fold: once C turns past the newest snapshot on the branch, those turns
 * are folded into it by the CONTEXT_SNAPSHOT agent; every K-th snapshot, or
 * one whose predecessor is gone, is rebuilt from the transcript. One fold
 * per reply, silent on failure, retried from its pending row.
 */
class ContextSnapshotServiceTest {

    private val conv = "conv-1"
    private val cust = "cust-1"
    private val messages = mutableMapOf<String, Message>()
    private val stored = mutableMapOf<String, ContextSnapshot>()

    private val snapshots = mockk<ContextSnapshotRepository>(relaxed = true)
    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val profiles = mockk<CustomerProfileRepository>()
    private val agents = mockk<AgentResolutionService>()
    private val executor = mockk<GenerationAgentExecutor>()
    private val costs = mockk<CostCalculationService>(relaxed = true)
    private var settings = ContextSettings(turnsPerSnapshot = 3)

    private val service = ContextSnapshotService(snapshots, conversations, profiles, agents, executor, costs, AppScope())

    private val variables = slot<Map<String, String>>()
    private val written = slot<ContextSnapshot>()
    private val agentDoc = SnapshotDoc(
        goal = "Plan the trip",
        facts = listOf(SnapshotItem("Budget is 2000 EUR", 1)),
        timeline = listOf(SnapshotTimelineLine(1, null, "asked about Lisbon")),
    )

    init {
        coEvery { profiles.getContextSettings(cust) } answers { settings }
        coEvery { conversations.getThreadMessage(conv, any()) } answers { messages[secondArg()]?.forThread() }
        coEvery { conversations.getThreadIdsBefore(conv, any()) } returns emptyList()
        coEvery { conversations.getThreadMessageBefore(conv, any()) } answers {
            // As the walk numbers them here: in the order they were made.
            val made = messages.keys.toList()
            made.getOrNull(made.indexOf(secondArg<Message>().messageId) - 1)?.let { messages.getValue(it).forThread() }
        }
        coEvery { conversations.markContextSnapshot(conv, any()) } returns true
        coEvery { snapshots.get(conv, any()) } answers { stored[secondArg()] }
        coEvery { snapshots.put(capture(written)) } answers { stored[written.captured.replyId] = written.captured }
        coEvery { agents.resolve(RequestType.CONTEXT_SNAPSHOT, cust) } returns
            ResolvedAgent(RequestType.CONTEXT_SNAPSHOT, "ContextSnapshotDefault", "GRP1")
        coEvery {
            executor.executeDetailedOnModel<SnapshotDoc>(any(), capture(variables), cust, "context_snapshot", any(), any(), any(), any())
        } answers { GenerationAgentExecutor.FailoverOutcome(agentDoc, AIVendor.OPENAI, "gpt-5.4-nano", 900, 300, 0) }
    }

    private fun message(id: String, role: String, previous: String?, snapshot: Boolean = false, author: String = cust) =
        Message(
            messageId = id, conversationId = conv, text = "text of $id", client = "REACT_APP", role = role,
            customerId = author, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "m")),
            previousMessageId = previous, contextSnapshot = snapshot,
        ).also { messages[id] = it }

    private fun branch(count: Int, prefix: String = "", from: String? = null, firstTurn: Int = 1): String {
        var previous = from
        for (t in firstTurn until firstTurn + count) {
            message("${prefix}u$t", "user", previous)
            message("${prefix}a$t", "assistant", "${prefix}u$t")
            previous = "${prefix}a$t"
        }
        return previous!!
    }

    /** Marks reply a[t] as folded, with a stored snapshot unless [missing]. */
    private fun snapshotAt(t: Int, foldsSinceRebuild: Int = 0, prefix: String = "", missing: Boolean = false) {
        val id = "${prefix}a$t"
        messages[id] = messages.getValue(id).copy(contextSnapshot = true)
        if (missing) return
        stored[id] = ContextSnapshot(
            conversationId = conv, customerId = cust, replyId = id, userMessageId = "${prefix}u$t", turn = t,
            basedOn = null, foldsFromTurn = 1, rebuiltAtTurn = t - 3 * foldsSinceRebuild, foldsSinceRebuild = foldsSinceRebuild,
            turns = (1..t).associateWith { TurnIds("${prefix}u$it", "${prefix}a$it") }, authors = setOf(cust),
            doc = SnapshotDoc(goal = "goal at $t", timeline = (1..t).map { SnapshotTimelineLine(it, null, "turn $it") }),
            tokensEstimate = 100,
        )
    }

    @Test
    fun `the first snapshot is built from the transcript`() = runTest {
        branch(3)
        assertEquals(FoldStatus.OK, service.fold(cust, conv, "a3", emptyMap()))

        assertEquals("rebuild", variables.captured["mode"])
        assertEquals("none", variables.captured["previousSnapshot"])
        assertEquals("1", variables.captured["firstTurn"])
        assertEquals("3", variables.captured["lastTurn"])
        assertTrue(variables.captured.getValue("turns").startsWith("T1\nUser: text of u1"))
        val snapshot = written.captured
        assertEquals(3, snapshot.turn)
        assertEquals("a3", snapshot.replyId)
        assertEquals("u3", snapshot.userMessageId)
        assertNull(snapshot.basedOn)
        assertEquals(0, snapshot.foldsSinceRebuild)
        assertEquals(3, snapshot.rebuiltAtTurn)
        assertEquals((1..3).associateWith { TurnIds("u$it", "a$it") }, snapshot.turns)
        assertEquals(setOf(cust), snapshot.authors)
        assertEquals(listOf(1, 2, 3), snapshot.doc.timeline.map { it.t }, "the turns the agent skipped get a line")
        coVerify { conversations.markContextSnapshot(conv, "a3") }
    }

    @Test
    fun `a knowledge or attachment source reaches the fold by its kind only, a web page whole`() = runTest {
        branch(3)
        messages["a2"] = messages.getValue("a2").copy(
            webSourcesJson = """[{"index":1,"title":"Lisbon guide","url":"https://lisbon.example","origin":"web"},
                {"index":2,"title":"Mom's lab results","url":"","origin":"knowledge","ref":{"type":"note","key":"n1"}},
                {"index":3,"title":"passport-scan.pdf","url":"","origin":"attachment"}]"""
        )
        assertEquals(FoldStatus.OK, service.fold(cust, conv, "a3", emptyMap()))

        val turns = variables.captured.getValue("turns")
        assertTrue("Sources: [1] Lisbon guide — https://lisbon.example · [2] (knowledge base) · [3] (attachment)" in turns, turns)
        assertFalse("Mom's lab results" in turns || "passport-scan" in turns)
    }

    @Test
    fun `a fold reads the previous snapshot and only the turns since`() = runTest {
        branch(6)
        snapshotAt(3)
        assertEquals(FoldStatus.OK, service.fold(cust, conv, "a6", emptyMap()))

        assertEquals("fold", variables.captured["mode"])
        assertTrue(variables.captured.getValue("previousSnapshot").contains("goal at 3"))
        assertEquals("4", variables.captured["firstTurn"])
        val turns = variables.captured.getValue("turns")
        assertTrue(turns.startsWith("T4\n"), turns)
        assertFalse(turns.contains("T3\n"))
        val snapshot = written.captured
        assertEquals(6, snapshot.turn)
        assertEquals("a3", snapshot.basedOn)
        assertEquals(1, snapshot.foldsSinceRebuild)
        assertEquals(3, snapshot.rebuiltAtTurn)
        assertEquals(4, snapshot.foldsFromTurn)
        assertEquals((1..6).toSet(), snapshot.turns.keys)
        coVerify(exactly = 0) { conversations.getThreadMessage(conv, "u3") }
    }

    @Test
    fun `every K-th snapshot is rebuilt from the transcript`() = runTest {
        settings = ContextSettings(turnsPerSnapshot = 3, rebuildEvery = 2)
        branch(6)
        snapshotAt(3, foldsSinceRebuild = 1)
        service.fold(cust, conv, "a6", emptyMap())

        assertEquals("rebuild", variables.captured["mode"])
        assertEquals("1", variables.captured["firstTurn"])
        assertEquals(0, written.captured.foldsSinceRebuild)
        assertEquals(6, written.captured.rebuiltAtTurn)
        assertEquals("a3", written.captured.basedOn)
    }

    @Test
    fun `rebuilding every snapshot is K = 1`() = runTest {
        settings = ContextSettings(turnsPerSnapshot = 3, rebuildEvery = 1)
        branch(6)
        snapshotAt(3)
        service.fold(cust, conv, "a6", emptyMap())
        assertEquals("rebuild", variables.captured["mode"])
    }

    @Test
    fun `a previous snapshot that is gone means a rebuild`() = runTest {
        branch(6)
        snapshotAt(3, missing = true)
        service.fold(cust, conv, "a6", emptyMap())

        assertEquals("rebuild", variables.captured["mode"])
        assertEquals("none", variables.captured["previousSnapshot"])
        assertNull(written.captured.basedOn)
        assertEquals((1..6).toSet(), written.captured.turns.keys)
    }

    @Test
    fun `of a branch longer than a rebuild shows, the older turns are counted and named, not read`() = runTest {
        branch(700, prefix = "x")
        branch(1_500)
        messages["u800"] = messages.getValue("u800").copy(customerId = "cust-2")
        messages["u100"] = messages.getValue("u100").copy(customerId = "cust-3")
        every { conversations.reads } returns ConversationReads()
        fun heads() = messages.values.map { MessageHead.of(it, usageOf = "") }
        coEvery { conversations.getMessageHeads(conv, any(), any()) } answers { heads().filter { it.messageId in secondArg<List<String>>() } }
        coEvery { conversations.getHeadsBefore(conv, any()) } answers { heads().filter { it.sequence < secondArg<Int>() }.sortedBy { it.sequence }.takeLast(1_000) }

        assertEquals(FoldStatus.OK, service.fold(cust, conv, "a1500", emptyMap()))

        val snapshot = written.captured
        assertEquals(1_500 to "u1500", snapshot.turn to snapshot.userMessageId)
        assertEquals((501..1_500).associateWith { TurnIds("u$it", "a$it") }, snapshot.turns, "as many as a row takes")
        assertEquals(setOf(cust, "cust-2"), snapshot.authors)
        assertTrue(variables.captured.getValue("turns").trimEnd().contains("T1500\nUser: text of u1500"))
        assertTrue(variables.captured.getValue("firstTurn").toInt() in 1_100..1_497)
        coVerify(exactly = 0) { conversations.getThreadMessage(conv, "a${1_500 - FoldInput.mostShown(3) - 1}") }
        coVerify(atMost = 2 * FoldInput.mostShown(3) + 1) { conversations.getThreadMessage(conv, any()) }
    }

    @Test
    fun `a fold goes over a reply that wasn't saved, to the snapshot before it or the start`() = runTest {
        branch(3)
        snapshotAt(3)
        branch(3, from = "not stored", firstTurn = 4)
        assertEquals(FoldStatus.OK, service.fold(cust, conv, "a6", emptyMap()))
        assertEquals(listOf("fold", "4", "6"), listOf("mode", "firstTurn", "lastTurn").map { variables.captured[it] })
        assertEquals("a3" to (1..6).associateWith { TurnIds("u$it", "a$it") }, written.captured.let { it.basedOn to it.turns })

        settings = ContextSettings(turnsPerSnapshot = 3, rebuildEvery = 1)
        stored.remove("a6")
        messages["a6"] = messages.getValue("a6").copy(contextSnapshot = false)
        assertEquals(FoldStatus.OK, service.fold(cust, conv, "a6", emptyMap()))
        assertEquals(listOf("rebuild", "1", "6"), listOf("mode", "firstTurn", "lastTurn").map { variables.captured[it] })
    }

    @Test
    fun `a fold into a snapshot that names as many turns as a row takes names the newest`() = runTest {
        branch(1_006)
        snapshotAt(1_003)
        assertEquals(FoldStatus.OK, service.fold(cust, conv, "a1006", emptyMap()))
        assertEquals("fold", variables.captured["mode"])
        assertEquals((7..1_006).toSet(), written.captured.turns.keys)
    }

    @Test
    fun `what a fold holds of a message is what it may show of it`() = runTest {
        val long = message("m", "assistant", null).copy(text = "word ".repeat(80_000), activityJson = "[${"0,".repeat(9_000)}0]", toolResultsJson = "[1]", systemPrompt = "s")
        val shown = FoldInput.shown(long)
        assertTrue(shown.text.length < 20_000 && shown.activityJson == null && shown.systemPrompt.isEmpty())
        val turn = listOf(BranchTurn(1, listOf(message("u", "user", null), long.copy(previousMessageId = "u"))))
        val trimmed = listOf(BranchTurn(1, turn.single().messages.map(FoldInput::shown)))
        for (rebuild in listOf(true, false)) assertEquals(FoldInput.render(turn, rebuild, 3, 1).text, FoldInput.render(trimmed, rebuild, 3, 1).text)
    }

    @Test
    fun `each reply is folded once`() = runTest {
        branch(3)
        snapshotAt(3)
        assertEquals(FoldStatus.EXISTS, service.fold(cust, conv, "a3", emptyMap()))
        coVerify(exactly = 0) { executor.executeDetailedOnModel<SnapshotDoc>(any(), any(), any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `turned off, nothing is folded`() = runTest {
        settings = ContextSettings(enabled = false)
        branch(3)
        assertEquals(FoldStatus.DISABLED, service.fold(cust, conv, "a3", emptyMap()))
        coVerify(exactly = 0) { executor.executeDetailedOnModel<SnapshotDoc>(any(), any(), any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a branch folds from its own snapshots only`() = runTest {
        val trunk = branch(3)
        snapshotAt(3)
        // Branch A continues to turn 6 and is folded there; branch B leaves turn 3 on its own.
        branch(3, prefix = "A", from = trunk, firstTurn = 4)
        messages["Aa6"] = messages.getValue("Aa6").copy(contextSnapshot = true)
        stored["Aa6"] = stored.getValue("a3").copy(replyId = "Aa6", turn = 6)
        branch(3, prefix = "B", from = trunk, firstTurn = 4)

        service.fold(cust, conv, "Ba6", emptyMap())

        assertEquals("fold", variables.captured["mode"])
        assertEquals("a3", written.captured.basedOn)
        assertEquals(TurnIds("Bu4", "Ba4"), written.captured.turns[4])
        assertTrue(variables.captured.getValue("turns").contains("text of Bu5"))
        assertFalse(variables.captured.getValue("turns").contains("text of Au5"))
    }

    @Test
    fun `a regenerated reply gets its own fold`() = runTest {
        branch(3)
        snapshotAt(3)
        message("a3b", "assistant", "u3")

        assertEquals(FoldStatus.OK, service.fold(cust, conv, "a3b", emptyMap()))
        assertEquals("a3b", written.captured.replyId)
        assertEquals(TurnIds("u3", "a3b"), written.captured.turns[3])
        assertEquals("rebuild", variables.captured["mode"])
    }

    @Test
    fun `the fold runs on the snapshot model, capped by the size setting`() = runTest {
        val model = AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")
        settings = ContextSettings(turnsPerSnapshot = 3, snapshotModel = model)
        branch(3)
        service.fold(cust, conv, "a3", emptyMap())
        coVerify {
            executor.executeDetailedOnModel<SnapshotDoc>(
                any(), any(), cust, "context_snapshot", SnapshotDoc.SCHEMA, model, 3000 * 2, any()
            )
        }
    }

    @Test
    fun `the fold is queued when the turn starts C turns past the newest snapshot, counting from it`() = runTest {
        branch(7)
        snapshotAt(3)
        coEvery { snapshots.claimPending(cust, conv, any(), any()) } returns false
        val window = ContextWindow(messages = emptyList(), turnsSinceSnapshot = 4, read = mapOf("a7" to messages.getValue("a7")))

        service.onTurnStarted(cust, conv, "a7", window, ContextSettings(turnsPerSnapshot = 6))
        service.onTurnStarted(cust, conv, "a7", window.copy(turnsSinceSnapshot = 2), ContextSettings(turnsPerSnapshot = 3))
        service.onTurnStarted(cust, conv, "a7", window, ContextSettings(turnsPerSnapshot = 3, enabled = false))
        service.onTurnStarted(cust, conv, "u7", window, ContextSettings(turnsPerSnapshot = 3))
        coVerify(exactly = 0, timeout = 300) { snapshots.claimPending(any(), any(), any(), any()) }

        service.onTurnStarted(cust, conv, "a7", window, ContextSettings(turnsPerSnapshot = 3))
        coVerify(timeout = 2_000) { snapshots.claimPending(cust, conv, "a7", any()) }
    }

    @Test
    fun `only two folds run beside the turns that started them, the rest stay queued for the reconciler (UA-799)`() = runTest {
        branch(3)
        coEvery { snapshots.claimPending(cust, conv, any(), any()) } returns true
        val folding = java.util.concurrent.atomic.AtomicInteger()
        coEvery { profiles.getContextSettings(cust) } coAnswers { folding.incrementAndGet(); kotlinx.coroutines.awaitCancellation() }
        val replies = listOf("a1", "a2", "a3")
        val window = ContextWindow(messages = emptyList(), turnsSinceSnapshot = 4, read = replies.associateWith { messages.getValue(it) })

        replies.forEach { service.onTurnStarted(cust, conv, it, window, ContextSettings(turnsPerSnapshot = 3)) }

        replies.forEach { coVerify(timeout = 2_000) { snapshots.claimPending(cust, conv, it, any()) } }
        Thread.sleep(300)
        assertEquals(2, folding.get())
        coVerify(exactly = 0) { snapshots.deletePending(any(), any()) }
    }

    @Test
    fun `a final outcome clears the pending row, a failure keeps it for a retry`() = runTest {
        branch(3)
        service.foldAndSettle(cust, conv, "a3", emptyMap())
        coVerify(exactly = 1) { snapshots.deletePending(conv, "a3") }

        coEvery {
            executor.executeDetailedOnModel<SnapshotDoc>(any(), any(), any(), any(), any(), any(), any(), any())
        } throws CustomerAIFailoverException("all failed", listOf("OPENAI/m: 500"))
        branch(3, prefix = "X")
        service.foldAndSettle(cust, conv, "Xa3", emptyMap())
        coVerify(exactly = 0) { snapshots.deletePending(conv, "Xa3") }

        coEvery {
            executor.executeDetailedOnModel<SnapshotDoc>(any(), any(), any(), any(), any(), any(), any(), any())
        } throws NoCustomerAIKeyException("no key")
        branch(3, prefix = "Y")
        service.foldAndSettle(cust, conv, "Ya3", emptyMap())
        coVerify(exactly = 1) { snapshots.deletePending(conv, "Ya3") }
    }

    @Test
    fun `the reconciler gives up after the attempts cap`() = runTest {
        coEvery { snapshots.duePending(any(), any()) } returns listOf(PendingSnapshot(conv, cust, "a3", 3))
        coEvery { snapshots.startPendingAttempt(conv, "a3", any()) } returns 4
        service.processDuePending()
        coVerify { snapshots.deletePending(conv, "a3") }
        coVerify(exactly = 0) { executor.executeDetailedOnModel<SnapshotDoc>(any(), any(), any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a fork copies the snapshots whose turns it copied, remapped onto its ids`() = runTest {
        branch(6)
        snapshotAt(3)
        snapshotAt(6)
        val copies = mutableListOf<ContextSnapshot>()
        coEvery { snapshots.put(capture(copies)) } returns Unit
        val newIds = (1..3).flatMap { listOf("u$it", "a$it") }.associateWith { "f-$it" }

        val copied = service.copyForFork(conv, "fork-1", "cust-2", newIds::get, listOf("a2", "a3", "a6"))

        assertEquals(1, copied)
        val copy = copies.single()
        assertEquals("fork-1", copy.conversationId)
        assertEquals("f-a3", copy.replyId)
        assertEquals("cust-2", copy.customerId)
        assertEquals(TurnIds("f-u2", "f-a2"), copy.turns[2])
        assertEquals("goal at 3", copy.doc.goal)
    }

    @Test
    fun `unreadable agent output is a failure, not an empty snapshot`() {
        assertEquals("g", service.parseDoc("```json\n{\"goal\":\"g\",\"timeline\":[]}\n```").goal)
        kotlin.test.assertFailsWith<IllegalStateException> { service.parseDoc("  ") }
        kotlin.test.assertFailsWith<IllegalStateException> { service.parseDoc("not json") }
    }
}
