package com.genflowly.service

import com.genflowly.models.api.ProviderClaimCounts
import com.genflowly.repository.ProviderStatsRepository
import com.genflowly.repository.ProviderStatsRow
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import mu.KotlinLogging
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse

/**
 * Per-provider claim stats: the activity log of a comparison run (fixture
 * claim-comparison-audit.json: OpenAI and xAI answer, three facts, one
 * disputed and checked) turns into counts per vendor + model, and the stats
 * endpoint's service sums them for the caller's account over a date range.
 */
class ProviderStatsServiceTest {

    private val events: List<String> = Json.parseToJsonElement(
        javaClass.getResource("/activity/claim-comparison-audit.json")!!.readText()
    ).let { it as JsonArray }.map { it.toString() }

    private val openai = "openai" to "gpt-5.4-nano"
    private val xai = "xai" to "grok-4.3"

    @Test
    fun `every evidence verdict links back to a fact and to the vendors' claims`() {
        val run = ClaimAudit.of(events)!!

        assertEquals(5, run.claims.size)
        assertEquals(3, run.clusters.size)
        val verdict = run.verdicts.single()
        assertEquals("supported", verdict.verdict)
        val fact = run.clusters.single { it.ids.any(verdict.claimIds::contains) }
        assertEquals(setOf("c0000000001"), fact.agree)
        assertEquals(setOf("c0000000004"), fact.disagree)
        val byId = run.claims.associateBy { it.id }
        assertEquals(setOf(openai, xai), verdict.claimIds.map { byId[it]!!.vendor to byId[it]!!.model }.toSet())
    }

    @Test
    fun `counts match the hand-counted totals`() {
        val counts = ClaimAudit.counts(ClaimAudit.of(events)!!)

        // OpenAI made 3 claims and stated every reference; its height claim was supported.
        // xAI made 2: it disputed the height (contradicted by the evidence), left out
        // the construction years and agreed on the completion.
        assertEquals(
            listOf(
                ProviderClaimCounts("openai", "gpt-5.4-nano", claims = 3, agreed = 3, supported = 1),
                ProviderClaimCounts("xai", "grok-4.3", claims = 2, agreed = 1, disputed = 1, omitted = 1, contradicted = 1),
            ),
            counts,
        )
    }

    @Test
    fun `a run without claims is not a comparison`() {
        assertNull(ClaimAudit.of(listOf("""{"v":2,"at":0,"type":"turn.start"}""", """{"v":2,"type":"turn.end","outcome":"completed"}""")))
        assertNull(ClaimAudit.of(listOf("not json")))
    }

    private val repository = mockk<ProviderStatsRepository>(relaxed = true)
    private val graphService = mockk<GraphService>()
    private val service = ProviderStatsService(repository, graphService, KotlinLogging.logger("test"))

    @Test
    fun `a finished run records one row per vendor and model`() = runTest {
        val rows = slot<List<ProviderStatsRow>>()
        coEvery { repository.putRun("CU1", "GR1", capture(rows)) } returns Unit

        service.recordRun("CU1", "GR1", "run_1", events, "2026-12-01T10:00:00Z")

        assertEquals(listOf("openai", "xai"), rows.captured.map { it.counts.vendor })
        assertTrue(rows.captured.all { it.runId == "run_1" && it.recordedAt == "2026-12-01T10:00:00Z" })
    }

    @Test
    fun `a run without claims records nothing`() = runTest {
        service.recordRun("CU1", "GR1", "run_2", listOf("""{"v":2,"at":0,"type":"turn.start"}"""), "2026-12-01T10:00:00Z")
        coVerify(exactly = 0) { repository.putRun(any(), any(), any()) }
    }

    @Test
    fun `totals sum the caller's rows of the agent between two UTC dates`() = runTest {
        coEvery { graphService.getAgent("CU1", "GR1") } returns mockk(relaxed = true)
        val counts = ClaimAudit.counts(ClaimAudit.of(events)!!)
        coEvery { repository.rows("CU1", "GR1", "2026-12-01T00:00:00", "2026-12-02T23:59:59.999999999Z~") } returns
            counts.map { ProviderStatsRow("run_1", "2026-12-01T10:00:00Z", it) } +
            counts.map { ProviderStatsRow("run_2", "2026-12-02T09:00:00Z", it) }

        val totals = service.totals("CU1", "GR1", "2026-12-01", "2026-12-02")

        assertEquals(2, totals.runs)
        assertEquals("2026-12-01", totals.from)
        assertEquals(
            listOf(
                ProviderClaimCounts("openai", "gpt-5.4-nano", claims = 6, agreed = 6, supported = 2),
                ProviderClaimCounts("xai", "grok-4.3", claims = 4, agreed = 2, disputed = 2, omitted = 2, contradicted = 2),
            ),
            totals.providers,
        )
    }

    @Test
    fun `another account's agent and bad dates are refused`() = runTest {
        coEvery { graphService.getAgent("CU2", "GR1") } throws IllegalStateException("Agent (graph) 'GR1' not found.")
        coEvery { graphService.getAgent("CU1", "GR1") } returns mockk(relaxed = true)

        assertThrows<IllegalStateException> { service.totals("CU2", "GR1", null, null) }
        assertThrows<IllegalArgumentException> { service.totals("CU1", "GR1", "Dec 1", null) }
        assertThrows<IllegalArgumentException> { service.totals("CU1", "GR1", "2026-12-02", "2026-12-01") }
        coVerify(exactly = 0) { repository.rows("CU2", any(), any(), any()) }
    }

    @Test
    fun `the repository reads only the caller's rows of the agent, bounded by the dates`() = runTest {
        val dynamo = mockk<DynamoDbClient>()
        val requests = mutableListOf<QueryRequest>()
        every { dynamo.query(capture(requests)) } returns QueryResponse.builder().items(emptyList()).build()
        val repo = ProviderStatsRepository(dynamo, KotlinLogging.logger("test"))

        repo.rows("CU1", "GR1", "2026-12-01T00:00:00", "2026-12-02T23:59:59.999999999Z~")
        repo.rows("CU1", "GR1", null, null)

        val (ranged, all) = requests
        assertEquals("#a = :a AND #r BETWEEN :from AND :to", ranged.keyConditionExpression())
        assertEquals("CU1", ranged.expressionAttributeValues()[":a"]!!.s())
        assertEquals("GR1#2026-12-01T00:00:00", ranged.expressionAttributeValues()[":from"]!!.s())
        assertEquals("GR1#2026-12-02T23:59:59.999999999Z~", ranged.expressionAttributeValues()[":to"]!!.s())
        assertEquals("GR1#", all.expressionAttributeValues()[":from"]!!.s())
        assertEquals("GR1#~", all.expressionAttributeValues()[":to"]!!.s())
        // A row's sort key is its agent then its time, so the day's bounds hold every row of those days, and no other agent's.
        assertTrue("GR1#2026-12-02T23:59:59.5Z#run_2#xai#grok-4.3" < "GR1#2026-12-02T23:59:59.999999999Z~")
        assertTrue("GR1#2026-12-01T00:00:00" < "GR1#2026-12-01T00:00:00.1Z#run_1#openai#gpt-5.4-nano")
        assertTrue("GR10#2026-12-01T00:00:00.1Z#run_1#openai#gpt-5.4-nano" !in "GR1#".."GR1#~")
    }

    @Test
    fun `a row is keyed by the account, so the account purge finds it`() = runTest {
        val dynamo = mockk<DynamoDbClient>()
        val writes = mutableListOf<software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest>()
        every { dynamo.batchWriteItem(capture(writes)) } returns
            software.amazon.awssdk.services.dynamodb.model.BatchWriteItemResponse.builder().build()
        val repo = ProviderStatsRepository(dynamo, KotlinLogging.logger("test"))

        repo.putRun("CU1", "GR1", listOf(ProviderStatsRow("run_1", "2026-12-01T10:00:00Z", ProviderClaimCounts("xai", "grok-4.3"))))

        val item = writes.single().requestItems().values.single().single().putRequest().item()
        assertEquals("CU1", item["agentKey"]!!.s())
        assertEquals("GR1#2026-12-01T10:00:00Z#run_1#xai#grok-4.3", item["recordKey"]!!.s())
    }

    @Test
    fun `a checked item whose agreeing ids aren't claims counts by the matrix`() {
        val edited = events.map { e ->
            if ("\"step.branch\"" in e && "\"FE2\"" in e) {
                e.replace(Regex("\"item\": ?\\{.*\\}\\}$"), "\"item\": {\"reference\": \"330 m\", " +
                    "\"why\": \"x\", \"agree\": [\"Answer A\"], \"disagree\": [\"c0000000004\"]}}")
            } else e
        }
        val counts = ClaimAudit.counts(ClaimAudit.of(edited)!!).associateBy { it.vendor }
        // Supported, credited to the matrix's agreeing side (OpenAI), as without sides.
        assertEquals(1, counts.getValue("openai").supported)
        assertEquals(1, counts.getValue("xai").contradicted)
    }

    @Test
    fun `a verdict counts for the sides its checked item names, even when that is the minority statement`() {
        // Align put xAI's 324 m statement up for checking, and the evidence contradicts it.
        val edited = events.map { e ->
            if ("\"step.branch\"" in e && "\"FE2\"" in e) {
                e.replace(Regex("\"item\": ?\\{.*\\}\\}$"), "\"item\": {\"reference\": \"The Eiffel Tower is about 324 meters tall.\", " +
                    "\"instead\": \"330 m\", \"why\": \"330 m vs 324 m\", \"agree\": [\"c0000000004\"], \"disagree\": [\"c0000000001\"]}}")
            } else if ("\"CHK\"" in e && "\"step.end\"" in e) e.replace("\"supported\"", "\"contradicted\"") else e
        }
        val run = ClaimAudit.of(edited)!!
        assertEquals(ClaimAudit.Cluster(setOf("c0000000004"), setOf("c0000000001")), run.verdicts.single().sides)

        val counts = ClaimAudit.counts(run).associateBy { it.vendor }
        assertEquals(1, counts.getValue("xai").contradicted)
        assertEquals(0, counts.getValue("openai").contradicted)
        assertEquals(1, counts.getValue("openai").noEvidence)
    }
}
