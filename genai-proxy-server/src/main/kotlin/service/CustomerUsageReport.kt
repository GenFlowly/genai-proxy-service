package com.genflowly.service

import com.genflowly.models.UsageCategory
import com.genflowly.models.UsageRollupRow
import com.genflowly.models.api.AdminCustomerUsageResponse
import com.genflowly.models.api.AdminEmbeddingUsage
import com.genflowly.models.api.AdminLlmUsage
import com.genflowly.models.api.AdminUsageDay
import com.genflowly.models.api.AdminUsageTotals
import com.genflowly.models.api.AdminVectorDbUsage
import com.genflowly.models.api.AdminWebSearchUsage
import java.math.BigDecimal
import kotlin.math.roundToLong

/**
 * One customer's usage between two UTC dates, from the rows of one range
 * Query on CustomerAIUsage (see [UsageSummaryService.getCustomerUsageReport]),
 * aggregated in memory. [toResponse] is the admin page's JSON and
 * [csvLines] its export, one line per day, category, vendor, model and
 * bucket, from the same rows, so the CSV adds up to the JSON. DEVELOPER
 * rows are left out: they re-count LLM turns per developer API key.
 */
class CustomerUsageReport(
    val customerId: String,
    val from: String,
    val to: String,
    rows: List<UsageRollupRow>,
    /** The rate card's web_search rates (USD per credit), by search depth. */
    private val webSearchRates: Map<String, Double>,
) {
    private val rows: List<UsageRollupRow> = rows
        .filter { it.category != UsageCategory.DEVELOPER }
        .sortedWith(compareBy<UsageRollupRow>({ it.date }, { it.category.storageKey }, { it.vendor }, { it.dim3 }))

    fun toResponse(): AdminCustomerUsageResponse {
        val llm = rowsOf(UsageCategory.LLM).groupBy { it.vendor to it.dim3 }.map { (key, group) ->
            AdminLlmUsage(
                vendor = key.first,
                model = key.second,
                requests = group.count(REQUESTS),
                inputTokens = group.count("inputTokens"),
                outputTokens = group.count("outputTokens"),
                totalTokens = group.count(TOTAL_TOKENS),
                cacheReadTokens = group.count("cacheReadTokens"),
                cacheWriteTokens = group.count("cacheWriteTokens"),
                reasoningTokens = group.count("reasoningTokens"),
                audioInputTokens = group.count("audioInputTokens"),
                audioOutputTokens = group.count("audioOutputTokens"),
                extra = group.flatMap { it.extraBuckets().entries }
                    .groupBy({ it.key }, { it.value })
                    .mapValues { (_, counts) -> counts.sum() }
                    .toSortedMap(),
                costUsd = group.dollars(COST),
                reasoningCostUsd = group.dollars("reasoningCostUsd"),
            )
        }.sortedWith(compareByDescending<AdminLlmUsage> { it.costUsd }.thenBy { it.vendor }.thenBy { it.model })

        val embeddings = rowsOf(UsageCategory.EMBEDDING).groupBy { it.vendor to it.dim3 }.map { (key, group) ->
            AdminEmbeddingUsage(key.first, key.second, group.count(REQUESTS), group.count(TOTAL_TOKENS), group.dollars(COST))
        }.sortedWith(compareByDescending<AdminEmbeddingUsage> { it.costUsd }.thenBy { it.vendor }.thenBy { it.model })

        val vectorDb = rowsOf(UsageCategory.VECTOR_DB).groupBy { it.vendor to it.dim3 }.map { (key, group) ->
            AdminVectorDbUsage(key.first, key.second, group.count(OPERATIONS))
        }.sortedWith(compareByDescending<AdminVectorDbUsage> { it.count }.thenBy { it.operation })

        val webSearch = rowsOf(UsageCategory.WEB_SEARCH).groupBy { it.vendor to it.dim3 }.map { (key, group) ->
            AdminWebSearchUsage(
                vendor = key.first,
                depth = key.second,
                searches = group.count(REQUESTS),
                credits = group.count(CREDITS),
                costUsd = round(group.sumOf(::webSearchCost)),
            )
        }.sortedWith(compareByDescending<AdminWebSearchUsage> { it.costUsd }.thenBy { it.depth })

        val llmCost = round(llm.sumOf { it.costUsd })
        val embeddingCost = round(embeddings.sumOf { it.costUsd })
        val webSearchCost = round(webSearch.sumOf { it.costUsd })
        return AdminCustomerUsageResponse(
            customerId = customerId,
            from = from,
            to = to,
            totals = AdminUsageTotals(
                costUsd = round(llmCost + embeddingCost + webSearchCost),
                llmCostUsd = llmCost,
                embeddingCostUsd = embeddingCost,
                webSearchCostUsd = webSearchCost,
                llmRequests = llm.sumOf { it.requests },
                llmTokens = llm.sumOf { it.totalTokens },
                embeddingCalls = embeddings.sumOf { it.calls },
                embeddingTokens = embeddings.sumOf { it.tokens },
                vectorDbOperations = vectorDb.sumOf { it.count },
                webSearches = webSearch.sumOf { it.searches },
                webSearchCredits = webSearch.sumOf { it.credits },
            ),
            llm = llm,
            embeddings = embeddings,
            vectorDb = vectorDb,
            webSearch = webSearch,
            byDay = rows.groupBy { it.date to it.category }.map { (key, group) -> day(key.first, key.second, group) },
            extraBuckets = llm.flatMap { it.extra.keys }.distinct().sorted(),
        )
    }

    /**
     * The export: a header, then one line per day, category, vendor, model
     * and bucket, each bucket under its stored name (`inputTokens`,
     * `extra.cache_1h`, `opCount`, ...). The model column holds the
     * operation for vector_db and the search depth for web_search, whose
     * rows also get an `estimatedCostUsd` line. Every text cell is escaped
     * against CSV injection ([csvCell]).
     */
    fun csvLines(): Sequence<String> = sequence {
        yield(CSV_HEADER)
        for (row in rows) {
            for ((bucket, value) in row.metrics.toSortedMap()) {
                yield(csvLine(row, bucket, plain(value)))
            }
            if (row.category == UsageCategory.WEB_SEARCH) {
                yield(csvLine(row, ESTIMATED_COST, plain(webSearchCost(row))))
            }
        }
    }

    private fun rowsOf(category: UsageCategory) = rows.filter { it.category == category }

    private fun day(date: String, category: UsageCategory, group: List<UsageRollupRow>): AdminUsageDay =
        when (category) {
            UsageCategory.LLM, UsageCategory.EMBEDDING ->
                AdminUsageDay(date, category.storageKey, group.count(REQUESTS), group.count(TOTAL_TOKENS), group.dollars(COST))
            UsageCategory.VECTOR_DB -> AdminUsageDay(date, category.storageKey, group.count(OPERATIONS))
            UsageCategory.WEB_SEARCH ->
                AdminUsageDay(date, category.storageKey, group.count(REQUESTS), costUsd = round(group.sumOf(::webSearchCost)))
            UsageCategory.DEVELOPER -> AdminUsageDay(date, category.storageKey, group.count(REQUESTS))
        }

    private fun webSearchCost(row: UsageRollupRow): Double = (row.metrics[CREDITS] ?: 0.0) * (webSearchRates[row.dim3] ?: 0.0)

    private fun csvLine(row: UsageRollupRow, bucket: String, value: String): String =
        listOf(row.date, row.category.storageKey, row.vendor, row.dim3, bucket).joinToString(",") { csvCell(it) } + ",$value"

    private fun List<UsageRollupRow>.count(metric: String): Long = sumOf { it.metrics[metric] ?: 0.0 }.roundToLong()

    private fun List<UsageRollupRow>.dollars(metric: String): Double = round(sumOf { it.metrics[metric] ?: 0.0 })

    companion object {
        const val CSV_HEADER = "date,category,vendor,model,bucket,value"
        const val ESTIMATED_COST = "estimatedCostUsd"
        private const val REQUESTS = "requestCount"
        private const val TOTAL_TOKENS = "totalTokens"
        private const val COST = "costUsd"
        private const val OPERATIONS = "opCount"
        private const val CREDITS = "creditCount"

        /** 10 decimal places, as the per-message cost: far below a micro-cent, no float noise. */
        private fun round(usd: Double): Double = (usd * 1e10).roundToLong() / 1e10

        /** A number as plain decimal text: 400, 0.0125, never 4E+2. */
        private fun plain(value: Double): String = BigDecimal.valueOf(value).stripTrailingZeros().toPlainString()

        /**
         * One CSV cell. A cell a spreadsheet would read as a formula (it
         * starts with =, +, -, @, a tab or a carriage return) gets a leading
         * apostrophe; a cell holding a comma, a quote or a line break is
         * quoted, its quotes doubled. Model and vendor names come from
         * customers and vendors, so every text cell goes through here.
         */
        fun csvCell(value: String): String {
            val safe = if (value.isNotEmpty() && value[0] in FORMULA_STARTS) "'$value" else value
            return if (safe.any { it == ',' || it == '"' || it == '\n' || it == '\r' }) {
                "\"" + safe.replace("\"", "\"\"") + "\""
            } else safe
        }

        private val FORMULA_STARTS = setOf('=', '+', '-', '@', '\t', '\r')
    }
}
