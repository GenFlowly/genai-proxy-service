package com.genflowly.lane

import com.genflowly.contract.DynamoDbLocal
import com.genflowly.models.PartBlock
import com.genflowly.models.PartScope
import com.genflowly.models.ShareRole
import com.genflowly.models.TextBlock
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.service.PartSnapshot
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.core.interceptor.Context
import software.amazon.awssdk.core.interceptor.ExecutionAttributes
import software.amazon.awssdk.core.interceptor.ExecutionInterceptor
import software.amazon.awssdk.core.interceptor.SdkExecutionAttribute
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.ceil
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The Instructions Page budgets, timed through the service layer on DynamoDB
 * Local (Docker, in memory, on this machine): a part with [FOLLOWERS]
 * followers committed (the commit answers after re-rendering every one),
 * part search over a realistic scope, and the instructions list with its
 * part boxes. These are DynamoDB Local numbers, not
 * dev's: no network to DynamoDB, no HTTP, and the retrieval server's vector
 * search is a stub that answers at once, so search's number is the proxy's
 * own share of it. The dev budgets (3 s, 400 ms p95) are measured by
 * scripts/instructions-walkthrough.py --budgets. Each line also counts the
 * DynamoDB calls one operation makes, which is what carries over to dev:
 * there each call costs the proxy's round trip to DynamoDB. To see what
 * that round trip does to the times, `-PddbLatencyMs=N` adds N ms before
 * every call (the reads that run at once wait at once).
 *
 * Tagged "budget": `./gradlew budgetTest` runs it, `./gradlew test` doesn't.
 * It asserts what was computed, never the times; the times are printed.
 */
@Tag("budget")
class InstructionBudgetsTest {

    private val owner = "CU-budget-owner"
    private val other = "CU-budget-other"
    private val calls = CallCounter()

    @BeforeEach
    fun setUp() = InstructionsStack.recreateTables()

    @Test
    fun `a part with 20 followers commits with every follower re-rendered`() = runBlocking {
        val stack = InstructionsStack(calls.client)
        val partId = stack.parts.createPart(owner, "Citations", text(1)).id
        val followers = (1..FOLLOWERS).map { n ->
            stack.instructions.createInstructionWithGeneratedPersona(
                owner, "Follower $n", "", null, blocks = listOf(TextBlock("Follower $n."), PartBlock(partId, null)),
            ).id
        }
        stack.backgroundWorkDone()

        val times = (2 until 2 + WARMUP_COMMITS + COMMITS).map { version ->
            val draft = stack.versioning.saveDraft(
                owner, VersionedType.PART, partId, SaveDraftRequest(version - 1, snapshot = PartSnapshot("Citations", text(version)).toJson()),
            )
            calls.reset()
            val started = System.nanoTime()
            val committed = stack.versioning.commit(owner, VersionedType.PART, partId, CommitRequest(draft.draft!!.rev))
            val ms = (System.nanoTime() - started) / 1e6
            calls.sample()
            assertEquals(version, committed.version)
            stack.backgroundWorkDone()
            ms
        }.drop(WARMUP_COMMITS)
        val counted = calls.describe(COMMITS)
        val withFollowers = calls.medianTotal(COMMITS)

        val lone = stack.parts.createPart(owner, "Alone", text(1)).id
        val alone = (2..4).map { version ->
            val draft = stack.versioning.saveDraft(
                owner, VersionedType.PART, lone, SaveDraftRequest(version - 1, snapshot = PartSnapshot("Alone", text(version)).toJson()),
            )
            calls.reset()
            stack.versioning.commit(owner, VersionedType.PART, lone, CommitRequest(draft.draft!!.rev))
            calls.total().also { stack.backgroundWorkDone() }
        }.sorted()[1]
        val perFollower = "%s; %d without followers, so %.1f per follower".format(counted, alone, (withFollowers - alone) / FOLLOWERS.toDouble())

        val last = 1 + WARMUP_COMMITS + COMMITS
        followers.forEachIndexed { i, id ->
            val (latest, _) = stack.instructions.latestFor(owner, id)!!
            assertEquals(last, latest.version, "follower ${i + 1}")
            assertEquals("Follower ${i + 1}.\n\n${text(last)}", latest.instructions)
        }
        record("commit of a part with $FOLLOWERS followers, the cascade included", times, perFollower, budget = "dev budget 3000 ms")
    }

    @Test
    fun `part search answers over own, shared and Library parts`() = runBlocking {
        val stack = InstructionsStack(calls.client)
        stack.discoverable(owner)
        val own = (1..OWN_PARTS).map { n ->
            val text = if (n <= MATCHING_OWN) "Cite every source, citations $n." else "Plain part $n."
            stack.parts.createPart(owner, "Own $n", text).id.also { id ->
                val draft = stack.versioning.saveDraft(owner, VersionedType.PART, id, SaveDraftRequest(1, snapshot = PartSnapshot("Own $n", "$text Revised.").toJson()))
                stack.versioning.commit(owner, VersionedType.PART, id, CommitRequest(draft.draft!!.rev))
            }
        }
        val shared = (1..SHARED_PARTS).map { n ->
            stack.parts.createPart(other, "Shared $n", if (n % 3 == 0) "Shared citations $n." else "Shared $n.").id
                .also { stack.parts.sharePart(it, owner, other, ShareRole.VIEW) }
        }
        val library = (1..LIBRARY_PARTS).map { n ->
            stack.parts.createPart(other, "Library $n", if (n % 5 == 0) "Library citations $n." else "Library $n.").id
                .also { stack.parts.sharePart(it, "PUBLIC", other, ShareRole.VIEW) }
        }
        stack.backgroundWorkDone()
        val inScope = own.size + shared.size + library.size

        val keyword = MATCHING_OWN + SHARED_PARTS / 3 + LIBRARY_PARTS / 5
        val all = timed { stack.parts.searchParts(owner, PartScope.ALL, "citations", PAGE).parts.size }
        assertTrue(all.answered in keyword..PAGE, "${all.answered} hits")
        val libraryOnly = timed { stack.parts.searchParts(owner, PartScope.LIBRARY, "citations", PAGE).parts.size }
        assertTrue(libraryOnly.answered in LIBRARY_PARTS / 5..LIBRARY_PARTS, "${libraryOnly.answered} hits")
        record("part search, scope all ($inScope parts in scope, $keyword keyword matches, ${all.answered} answered)", all.times, all.counted, budget = "dev budget p95 400 ms")
        record("part search, scope library ($LIBRARY_PARTS in scope, ${libraryOnly.answered} answered)", libraryOnly.times, libraryOnly.counted, budget = "dev budget p95 400 ms")
    }

    private class Timed(val times: List<Double>, val answered: Int, val counted: String)

    @Test
    fun `the instructions list answers every instruction with its part boxes`() = runBlocking {
        val stack = InstructionsStack(calls.client)
        stack.discoverable(owner)
        val ownParts = (1..OWN_LIST_PARTS).map { stack.parts.createPart(owner, "Part $it", "Part text $it.").id }
        val theirParts = (1..SHARED_LIST_PARTS).map { n ->
            stack.parts.createPart(other, "Theirs $n", "Their text $n.").id.also { stack.parts.sharePart(it, owner, other, ShareRole.VIEW) }
        }
        repeat(OWN_INSTRUCTIONS) { n ->
            stack.instructions.createInstructionWithGeneratedPersona(
                owner, "Mine $n", "", null,
                blocks = listOf(TextBlock("Mine $n."), PartBlock(ownParts[n % OWN_LIST_PARTS]), PartBlock(theirParts[n % SHARED_LIST_PARTS])),
            )
        }
        repeat(SHARED_INSTRUCTIONS) { n ->
            val id = stack.instructions.createInstructionWithGeneratedPersona(
                other, "Shared $n", "", null, blocks = listOf(TextBlock("Shared $n."), PartBlock(theirParts[n % SHARED_LIST_PARTS])),
            ).id
            stack.instructions.shareInstruction(id, owner, other, ShareRole.VIEW)
        }
        stack.backgroundWorkDone()
        val boxes = OWN_INSTRUCTIONS * 2 + SHARED_INSTRUCTIONS

        val listed = timed {
            val list = stack.instructions.listInstructions(owner).instructions
            assertEquals(boxes, list.sumOf { it.parts.size })
            assertTrue(list.all { row -> row.parts.all { it.latestVersion == 1 && !it.unavailable } })
            list.size
        }
        assertEquals(OWN_INSTRUCTIONS + SHARED_INSTRUCTIONS, listed.answered)
        record(
            "instructions list (${listed.answered} instructions, $boxes part boxes over ${OWN_LIST_PARTS + SHARED_LIST_PARTS} parts)",
            listed.times, listed.counted, budget = "no budget set",
        )
    }

    /** [SEARCHES] timed calls of [call] after [WARMUP_SEARCHES] untimed ones: their times, what the last answered, their DynamoDB calls. */
    private suspend fun timed(call: suspend () -> Int): Timed {
        repeat(WARMUP_SEARCHES) { call() }
        var answered = 0
        val times = (1..SEARCHES).map {
            calls.reset()
            val started = System.nanoTime()
            answered = call()
            ((System.nanoTime() - started) / 1e6).also { calls.sample() }
        }
        return Timed(times, answered, calls.describe(SEARCHES))
    }

    private fun record(what: String, times: List<Double>, counted: String, budget: String) {
        val sorted = times.sorted()
        fun percentile(fraction: Double) = sorted[maxOf(0, ceil(fraction * sorted.size).toInt() - 1)]
        println(
            "[budget on DynamoDB Local, not dev] %s: p50 %.0f ms, p95 %.0f ms, max %.0f ms over %d runs (%s); %s"
                .format(what, percentile(0.5), percentile(0.95), sorted.last(), sorted.size, budget, counted)
        )
    }

    private fun text(version: Int) = "Cite every source you use, revision $version."

    companion object {
        const val FOLLOWERS = 20
        const val WARMUP_COMMITS = 10
        const val COMMITS = 30
        const val OWN_PARTS = 60
        const val MATCHING_OWN = 20
        const val SHARED_PARTS = 15
        const val LIBRARY_PARTS = 25
        const val PAGE = 50
        const val WARMUP_SEARCHES = 20
        const val SEARCHES = 50
        const val OWN_LIST_PARTS = 10
        const val SHARED_LIST_PARTS = 5
        const val OWN_INSTRUCTIONS = 30
        const val SHARED_INSTRUCTIONS = 10
    }
}

/**
 * A client to DynamoDB Local that counts its calls by operation, and waits
 * [ADDED_LATENCY_MS] before each; [sample] keeps the count since [reset] as
 * one timed operation's.
 */
private class CallCounter {
    private val current = ConcurrentHashMap<String, AtomicInteger>()
    private val samples = mutableListOf<Map<String, Int>>()

    val client: DynamoDbClient = DynamoDbClient.builder()
        .endpointOverride(DynamoDbLocal.client.serviceClientConfiguration().endpointOverride().get())
        .region(DynamoDbLocal.client.serviceClientConfiguration().region())
        .credentialsProvider(DynamoDbLocal.client.serviceClientConfiguration().credentialsProvider())
        .overrideConfiguration { config ->
            config.addExecutionInterceptor(object : ExecutionInterceptor {
                override fun beforeTransmission(context: Context.BeforeTransmission, attributes: ExecutionAttributes) {
                    if (ADDED_LATENCY_MS > 0) Thread.sleep(ADDED_LATENCY_MS)
                }

                override fun afterExecution(context: Context.AfterExecution, attributes: ExecutionAttributes) {
                    current.computeIfAbsent(attributes.getAttribute(SdkExecutionAttribute.OPERATION_NAME)) { AtomicInteger() }.incrementAndGet()
                }
            })
        }
        .build()

    fun reset() = current.clear()

    fun sample() {
        samples += current.mapValues { it.value.get() }
    }

    /** The calls since [reset]. */
    fun total(): Int = current.values.sumOf { it.get() }

    /** The median sample's calls, of the last [count]. */
    fun medianTotal(count: Int): Int = samples.takeLast(count).map { it.values.sum() }.sorted().let { it[it.size / 2] }

    /** The median operation's calls, by operation, of the last [count] samples. */
    fun describe(count: Int): String {
        val kept = samples.takeLast(count).sortedBy { it.values.sum() }
        if (kept.isEmpty()) return "no DynamoDB calls counted"
        val median = kept[kept.size / 2]
        return "${median.values.sum()} DynamoDB calls (" + median.entries.sortedByDescending { it.value }.joinToString(", ") { "${it.key} ${it.value}" } + ")" +
            if (ADDED_LATENCY_MS > 0) ", $ADDED_LATENCY_MS ms added to each" else ""
    }

    companion object {
        val ADDED_LATENCY_MS: Long = System.getProperty("budget.ddbLatencyMs")?.toLongOrNull() ?: 0
    }
}
