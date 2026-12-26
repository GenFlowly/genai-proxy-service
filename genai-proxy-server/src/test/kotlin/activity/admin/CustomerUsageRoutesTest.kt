package com.genflowly.activity.admin

import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_ID
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.models.UsageCategory
import com.genflowly.models.UsageRollupRow
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.AdminCustomerUsageResponse
import com.genflowly.repository.AdminAuditLogRepository
import com.genflowly.repository.UsageRateCardRepository
import com.genflowly.repository.UsageRollupRepository
import com.genflowly.service.AdminAuditService
import com.genflowly.service.CustomerUsageAdminService
import com.genflowly.service.CustomerUsageReport
import com.genflowly.service.UsageSummaryService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import java.time.Instant
import java.time.LocalDate
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.json.Json
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** GET /api/v1/admin/customers/usage and its CSV export: who may read them, what they read, and that the two agree. */
class CustomerUsageRoutesTest {

    private val world = AdminTestWorld()
    private val rollups = mockk<UsageRollupRepository>()
    private val rates = mockk<UsageRateCardRepository>()
    private val service = CustomerUsageAdminService(
        world.profileRepo, UsageSummaryService(rollups, rates), today = { LocalDate.parse("2026-03-15") }
    )
    private val auditRepo = mockk<AdminAuditLogRepository>()
    private val written = mutableListOf<AdminAuditEntry>()
    private val audit = AdminAuditService(auditRepo, CoroutineScope(Dispatchers.Unconfined)) { Instant.parse("2026-03-15T08:30:00Z") }
    private val json = Json { ignoreUnknownKeys = true }

    private fun row(date: String, category: UsageCategory, vendor: String, dim3: String, vararg metrics: Pair<String, Double>) =
        UsageRollupRow(category, date, vendor, dim3, metrics.toMap())

    /** Two days either side of a month end, every category, a vendor bucket and a hostile model name. */
    private val rows = listOf(
        row("2026-01-31", UsageCategory.LLM, "ANTHROPIC", "claude-sonnet-4-6",
            "requestCount" to 2.0, "inputTokens" to 4550.0, "outputTokens" to 400.0, "totalTokens" to 4950.0,
            "cacheReadTokens" to 3000.0, "cacheWriteTokens" to 1500.0, "reasoningTokens" to 250.0,
            "costUsd" to 0.03, "reasoningCostUsd" to 0.00375, "extra.cache_1h" to 500.0, "extra.cache_5m" to 1000.0),
        row("2026-02-01", UsageCategory.LLM, "ANTHROPIC", "claude-sonnet-4-6",
            "requestCount" to 1.0, "inputTokens" to 100.0, "outputTokens" to 10.0, "totalTokens" to 110.0,
            "costUsd" to 0.0005, "extra.cache_1h" to 25.0),
        row("2026-02-01", UsageCategory.LLM, "OPENAI", "gpt-audio",
            "requestCount" to 1.0, "inputTokens" to 400.0, "outputTokens" to 250.0, "totalTokens" to 650.0,
            "audioInputTokens" to 320.0, "audioOutputTokens" to 200.0, "costUsd" to 0.0212,
            "extra.accepted_prediction_tokens" to 40.0),
        row("2026-02-01", UsageCategory.LLM, "OPENROUTER", "=HYPERLINK(\"http://x\",\"a,b\")",
            "requestCount" to 1.0, "inputTokens" to 5.0, "outputTokens" to 5.0, "totalTokens" to 10.0),
        row("2026-01-31", UsageCategory.EMBEDDING, "VOYAGE", "voyage-3.5",
            "requestCount" to 3.0, "totalTokens" to 1200.0, "costUsd" to 0.000072),
        row("2026-01-31", UsageCategory.VECTOR_DB, "milvus", "search", "opCount" to 4.0),
        row("2026-02-01", UsageCategory.VECTOR_DB, "milvus", "describe_collection", "opCount" to 9.0),
        row("2026-02-01", UsageCategory.WEB_SEARCH, "tavily", "advanced", "requestCount" to 2.0, "creditCount" to 4.0),
        row("2026-02-01", UsageCategory.DEVELOPER, "apikey", "KEY-1", "requestCount" to 1.0, "costUsd" to 0.0005),
    )

    init {
        coEvery { auditRepo.put(any(), any()) } answers { written += firstArg<AdminAuditEntry>() }
        coEvery { world.profileRepo.getAccount(any()) } returns null
        coEvery { world.profileRepo.getAccount(ADA) } returns CustomerAccount(AccountClass.PAYGO, AccountTier.FREE)
        coEvery { rollups.queryRange(any(), any(), any()) } returns emptyList()
        coEvery { rollups.queryRange(ADA, "2026-01-31", "2026-02-01") } returns rows
        coEvery { rates.getRates("web_search") } returns mapOf("basic" to 0.008, "advanced" to 0.016)
    }

    private fun ApplicationTestBuilder.setUp() {
        with(world) { installServerBasics() }
        routing { registerCustomerUsageRoutes(service, AdminGuard(world.profiles, world.appConfig, audit = audit)) }
    }

    private suspend fun ApplicationTestBuilder.usage(
        query: String,
        token: String = ADMIN_TOKEN,
        csv: Boolean = false,
        ifNoneMatch: String? = null,
    ): HttpResponse = client.get("/api/v1/admin/customers/usage${if (csv) ".csv" else ""}?$query") {
        bearerAuth(token)
        ifNoneMatch?.let { header(HttpHeaders.IfNoneMatch, it) }
    }

    private suspend fun HttpResponse.report() = json.decodeFromString<AdminCustomerUsageResponse>(bodyAsText())

    private suspend fun HttpResponse.code(): String? =
        Regex("\"code\":\"([A-Z_]+)\"").find(bodyAsText())?.groupValues?.get(1)

    @Test
    fun `an admin gets every bucket per vendor and model across a month end`() = testApplication {
        setUp()
        val response = usage("customerId=$ADA&from=2026-01-31&to=2026-02-01")

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("no-store", response.headers[HttpHeaders.CacheControl])
        val report = response.report()
        assertEquals(Triple(ADA, "2026-01-31", "2026-02-01"), Triple(report.customerId, report.from, report.to))

        val claude = report.llm.single { it.model == "claude-sonnet-4-6" }
        assertEquals(3L, claude.requests)
        assertEquals(listOf(4650L, 410L, 5060L, 3000L, 1500L, 250L), listOf(
            claude.inputTokens, claude.outputTokens, claude.totalTokens,
            claude.cacheReadTokens, claude.cacheWriteTokens, claude.reasoningTokens,
        ))
        assertEquals(mapOf("cache_1h" to 525L, "cache_5m" to 1000L), claude.extra)
        assertEquals(0.0305, claude.costUsd)
        assertEquals(0.00375, claude.reasoningCostUsd)
        val audio = report.llm.single { it.model == "gpt-audio" }
        assertEquals(320L to 200L, audio.audioInputTokens to audio.audioOutputTokens)
        assertEquals(listOf("claude-sonnet-4-6", "gpt-audio", "=HYPERLINK(\"http://x\",\"a,b\")"), report.llm.map { it.model })
        assertEquals(listOf("accepted_prediction_tokens", "cache_1h", "cache_5m"), report.extraBuckets)

        assertEquals(3L to 1200L, report.embeddings.single().let { it.calls to it.tokens })
        assertEquals(listOf("describe_collection" to 9L, "search" to 4L), report.vectorDb.map { it.operation to it.count })
        val search = report.webSearch.single()
        assertEquals(listOf(2L, 4L), listOf(search.searches, search.credits))
        assertEquals(0.064, search.costUsd)
        assertTrue(search.isEstimate)

        with(report.totals) {
            assertEquals(0.0517, llmCostUsd)
            assertEquals(0.000072, embeddingCostUsd)
            assertEquals(0.064, webSearchCostUsd)
            assertEquals(0.115772, costUsd)
            assertEquals(5L, llmRequests)
            assertEquals(13L, vectorDbOperations)
            assertEquals(2L to 4L, webSearches to webSearchCredits)
        }
        assertEquals(
            listOf("2026-01-31 embedding", "2026-01-31 llm", "2026-01-31 vector_db", "2026-02-01 llm", "2026-02-01 vector_db", "2026-02-01 web_search"),
            report.byDay.map { "${it.date} ${it.category}" },
        )
        assertNull(report.byDay.single { it.category == "vector_db" && it.date == "2026-02-01" }.costUsd)
        assertEquals(3L, report.byDay.single { it.category == "llm" && it.date == "2026-02-01" }.count)
        coVerify(exactly = 1) { rollups.queryRange(ADA, "2026-01-31", "2026-02-01") }
    }

    @Test
    fun `the same window with nothing new answers 304 with no body`() = testApplication {
        setUp()
        val etag = usage("customerId=$ADA&from=2026-01-31&to=2026-02-01").headers[HttpHeaders.ETag]!!

        val again = usage("customerId=$ADA&from=2026-01-31&to=2026-02-01", ifNoneMatch = etag)

        assertEquals(HttpStatusCode.NotModified, again.status)
        assertEquals("", again.bodyAsText())
        assertTrue(usage("customerId=$ADA&from=2026-01-30&to=2026-02-01", ifNoneMatch = etag).status == HttpStatusCode.OK)
    }

    @Test
    fun `without dates the window is the last 30 days to today`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.OK, usage("customerId=$ADA").status)
        coVerify(exactly = 1) { rollups.queryRange(ADA, "2026-02-14", "2026-03-15") }
    }

    @Test
    fun `a customer who is not an admin reads neither`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Forbidden, usage("customerId=$ADA", USER_TOKEN).status)
        assertEquals(HttpStatusCode.Forbidden, usage("customerId=$ADA", USER_TOKEN, csv = true).status)
        coVerify(exactly = 0) { rollups.queryRange(any(), any(), any()) }
        assertEquals(emptyList(), written)
    }

    @Test
    fun `an unknown customer is 404 with a code`() = testApplication {
        setUp()
        listOf(false, true).forEach { csv ->
            val response = usage("customerId=CU000000000000", csv = csv)
            assertEquals(HttpStatusCode.NotFound, response.status)
            assertEquals("PAYGO_CUSTOMER_NOT_FOUND", response.code())
        }
    }

    @Test
    fun `a bad window or a missing id is refused before anything is read`() = testApplication {
        setUp()
        val cases = listOf(
            "customerId=$ADA&from=2026-02-02&to=2026-02-01" to "USAGE_RANGE_INVALID",
            "customerId=$ADA&from=2025-12-01&to=2026-03-01" to "USAGE_RANGE_INVALID",
            "customerId=$ADA&from=2026-02-30" to "USAGE_RANGE_INVALID",
            "customerId=$ADA&to=yesterday" to "USAGE_RANGE_INVALID",
            "from=2026-02-01" to "PAYGO_CUSTOMER_ID_INVALID",
            "customerId=${"x".repeat(129)}" to "PAYGO_CUSTOMER_ID_INVALID",
        )
        cases.forEach { (query, code) ->
            val response = usage(query)
            assertEquals(HttpStatusCode.BadRequest, response.status, query)
            assertEquals(code, response.code(), query)
        }
        assertTrue(usage(cases[1].first).bodyAsText().contains("\"max\":\"90\""))
        assertEquals(HttpStatusCode.OK, usage("customerId=$ADA&from=2025-12-02&to=2026-03-01").status)
        coVerify(exactly = 1) { rollups.queryRange(any(), any(), any()) }
    }

    @Test
    fun `the export is a CSV attachment, safe to open in a spreadsheet, and audited with its window`() = testApplication {
        setUp()
        val response = usage("customerId=$ADA&from=2026-01-31&to=2026-02-01", csv = true)

        assertEquals(HttpStatusCode.OK, response.status)
        assertTrue(response.headers[HttpHeaders.ContentType]!!.startsWith("text/csv"))
        assertEquals(
            "attachment; filename=usage-$ADA-2026-01-31-2026-02-01.csv",
            response.headers[HttpHeaders.ContentDisposition],
        )
        val lines = response.bodyAsText().split("\r\n").filter { it.isNotEmpty() }
        assertEquals(CustomerUsageReport.CSV_HEADER, lines.first())
        assertTrue(
            "2026-02-01,llm,OPENROUTER,\"'=HYPERLINK(\"\"http://x\"\",\"\"a,b\"\")\",inputTokens,5" in lines,
            lines.joinToString("\n"),
        )
        assertTrue("2026-02-01,web_search,tavily,advanced,estimatedCostUsd,0.064" in lines)
        assertTrue("2026-01-31,llm,ANTHROPIC,claude-sonnet-4-6,extra.cache_1h,500" in lines)
        assertTrue(lines.none { ",developer," in it })

        val entry = written.single()
        assertEquals(ADMIN_ID, entry.adminCustomerId)
        assertEquals("GET", entry.method)
        assertEquals("/api/v1/admin/customers/usage.csv", entry.route)
        assertEquals(ADA, entry.targetId)
        assertEquals("usage.csv 2026-01-31..2026-02-01", entry.detail)
        assertEquals("ok", entry.outcome)
    }

    @Test
    fun `a refused export is audited too, and so is the JSON read, with its window`() = testApplication {
        setUp()
        usage("customerId=$ADA&from=2026-02-02&to=2026-02-01", csv = true)
        usage("customerId=$ADA&from=2026-01-31&to=2026-02-01")

        val (export, read) = written
        assertEquals(400 to "USAGE_RANGE_INVALID", export.status to export.outcome)
        assertEquals("usage.csv 2026-02-02..2026-02-01", export.detail)
        assertEquals(ADA, export.targetId)
        assertEquals(listOf("200", "ok", "usage 2026-01-31..2026-02-01", ADA, "GET", "/api/v1/admin/customers/usage"),
            listOf(read.status.toString(), read.outcome, read.detail, read.targetId, read.method, read.route))
        assertEquals(2, written.size)
    }

    @Test
    fun `the CSV adds up to the JSON`() = testApplication {
        setUp()
        val report = usage("customerId=$ADA&from=2026-01-31&to=2026-02-01").report()
        val cells = usage("customerId=$ADA&from=2026-01-31&to=2026-02-01", csv = true).bodyAsText()
            .split("\r\n").drop(1).filter { it.isNotEmpty() }.map(::parseCsvLine)

        fun sum(category: String, model: String?, bucket: String) =
            cells.filter { it[1] == category && (model == null || it[3] == model) && it[4] == bucket }.sumOf { it[5].toDouble() }

        report.llm.forEach { llm ->
            val model = if (llm.model.first() in "=+-@\t\r") "'${llm.model}" else llm.model
            assertEquals(llm.requests.toDouble(), sum("llm", model, "requestCount"), llm.model)
            assertEquals(llm.inputTokens.toDouble(), sum("llm", model, "inputTokens"), llm.model)
            assertEquals(llm.audioInputTokens.toDouble(), sum("llm", model, "audioInputTokens"), llm.model)
            llm.extra.forEach { (name, count) -> assertEquals(count.toDouble(), sum("llm", model, "extra.$name"), name) }
            assertClose(llm.costUsd, sum("llm", model, "costUsd"))
        }
        assertClose(report.totals.llmCostUsd, sum("llm", null, "costUsd"))
        assertClose(report.totals.embeddingCostUsd, sum("embedding", null, "costUsd"))
        assertClose(report.totals.webSearchCostUsd, sum("web_search", null, "estimatedCostUsd"))
        assertEquals(report.totals.vectorDbOperations.toDouble(), sum("vector_db", null, "opCount"))
        assertEquals(report.totals.embeddingCalls.toDouble(), sum("embedding", null, "requestCount"))
    }

    @Test
    fun `cells a spreadsheet would run are defused and quoted`() {
        assertEquals("'=1+2", CustomerUsageReport.csvCell("=1+2"))
        assertEquals("'+cmd", CustomerUsageReport.csvCell("+cmd"))
        assertEquals("'-1", CustomerUsageReport.csvCell("-1"))
        assertEquals("'@SUM(A1)", CustomerUsageReport.csvCell("@SUM(A1)"))
        assertEquals("'\tx", CustomerUsageReport.csvCell("\tx"))
        assertEquals("\"a,b\"", CustomerUsageReport.csvCell("a,b"))
        assertEquals("\"say \"\"hi\"\"\"", CustomerUsageReport.csvCell("say \"hi\""))
        assertEquals("\"line\nbreak\"", CustomerUsageReport.csvCell("line\nbreak"))
        assertEquals("gpt-5.4-nano", CustomerUsageReport.csvCell("gpt-5.4-nano"))
    }

    private fun assertClose(expected: Double, actual: Double) =
        assertTrue(abs(expected - actual) < 1e-9, "expected $expected, got $actual")

    /** A CSV line's cells, quotes undone (the leading apostrophe kept). */
    private fun parseCsvLine(line: String): List<String> {
        val cells = mutableListOf<String>()
        val cell = StringBuilder()
        var quoted = false
        var i = 0
        while (i < line.length) {
            val c = line[i]
            when {
                quoted && c == '"' && i + 1 < line.length && line[i + 1] == '"' -> { cell.append('"'); i++ }
                c == '"' -> quoted = !quoted
                c == ',' && !quoted -> { cells += cell.toString(); cell.clear() }
                else -> cell.append(c)
            }
            i++
        }
        cells += cell.toString()
        return cells
    }

    private companion object {
        const val ADA = "CUADA000000001"
    }
}
