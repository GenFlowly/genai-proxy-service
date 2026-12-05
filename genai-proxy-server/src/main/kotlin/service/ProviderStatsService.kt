package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ProviderStatsMessage
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
import com.genflowly.models.api.ProviderClaimCounts
import com.genflowly.models.api.ProviderStatsResponse
import com.genflowly.repository.ProviderStatsRepository
import com.genflowly.repository.ProviderStatsRow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import mu.KLogger
import java.time.LocalDate
import java.time.format.DateTimeParseException

/**
 * A comparison run's claims as its activity log records them: the steps'
 * audited outputs (output fields marked `audit`) and the For each branches'
 * items. Nothing here names a template's steps or keys; a run is a
 * comparison when its log holds claims (items with an `id` and a vendor).
 */
object ClaimAudit {

    data class Claim(val id: String, val vendor: String, val model: String)

    /** One fact: the claims that state its reference, and those that state something else. */
    data class Cluster(val agree: Set<String>, val disagree: Set<String>) {
        val ids get() = agree + disagree
    }

    /**
     * An evidence check on the claims it names. [sides] is the fact as the
     * checked item states it: the claims of the statement it checked and the
     * others. Without it, the fact is found among the clusters.
     */
    data class Verdict(val claimIds: Set<String>, val verdict: String, val sides: Cluster? = null)

    data class Run(val claims: List<Claim>, val clusters: List<Cluster>, val verdicts: List<Verdict>)

    private val json = Json { ignoreUnknownKeys = true }

    /** The claims, facts and verdicts in [events] (activity events as JSON), or null when it has no claims. */
    fun of(events: List<String>): Run? {
        val parsed = events.mapNotNull { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        val claims = linkedMapOf<String, Claim>()
        val clusters = mutableListOf<Cluster>()
        val checked = mutableListOf<Pair<JsonObject, String>>()
        parsed.filter { it.text("type") == "step.end" }.forEach { end ->
            val audit = end["audit"] as? JsonObject ?: return@forEach
            audit.values.forEach { value ->
                (value as? JsonArray)?.mapNotNull { it as? JsonObject }?.forEach { item ->
                    claimOf(item)?.let { claims.putIfAbsent(it.id, it) }
                    clusterOf(item)?.let { clusters += it }
                }
            }
            audit.text("verdict")?.let { checked += end to it }
        }
        if (claims.isEmpty()) return null
        // A verdict names its claims through the item of the branch that checked them.
        val items = parsed.filter { it.text("type") == "step.branch" }
            .associate { (it.text("node") to it.int("branch")) to (it["item"] ?: JsonObject(emptyMap())) }
        val verdicts = checked.mapNotNull { (end, verdict) ->
            val item = items[end.text("forEach") to end.int("branch")] ?: return@mapNotNull null
            val ids = strings(item).filter { it in claims }.toSet()
            val sides = (item as? JsonObject)?.let(::clusterOf)
                ?.let { Cluster(it.agree.filter(claims::containsKey).toSet(), it.disagree.filter(claims::containsKey).toSet()) }
            ids.takeIf { it.isNotEmpty() }?.let { Verdict(it, normalized(verdict), sides) }
        }
        return Run(claims.values.toList(), clusters, verdicts)
    }

    /**
     * Per vendor + model: claims made; per fact, agreed (it stated the
     * reference), disputed (it stated something else) or omitted; per
     * checked fact, its claim supported, contradicted or without evidence.
     * A claim that disagrees with a supported reference is contradicted; one
     * that disagrees with a contradicted reference wasn't itself checked. A
     * verdict counts for the sides its checked item names, so it follows the
     * statement that was checked.
     */
    fun counts(run: Run): List<ProviderClaimCounts> {
        val vendorOf = run.claims.associate { it.id to (it.vendor to it.model) }
        val providers = run.claims.map { it.vendor to it.model }.distinct()
        val totals = providers.associateWith { (vendor, model) -> ProviderClaimCounts(vendor, model) }.toMutableMap()
        fun add(provider: Pair<String, String>, change: (ProviderClaimCounts) -> ProviderClaimCounts) {
            totals[provider]?.let { totals[provider] = change(it) }
        }
        run.claims.forEach { claim -> add(claim.vendor to claim.model) { it.copy(claims = it.claims + 1) } }
        run.clusters.forEach { cluster ->
            val agreeing = cluster.agree.mapNotNull(vendorOf::get).toSet()
            val disagreeing = cluster.disagree.mapNotNull(vendorOf::get).toSet()
            providers.forEach { provider ->
                when (provider) {
                    in disagreeing -> add(provider) { it.copy(disputed = it.disputed + 1) }
                    in agreeing -> add(provider) { it.copy(agreed = it.agreed + 1) }
                    else -> add(provider) { it.copy(omitted = it.omitted + 1) }
                }
            }
        }
        run.verdicts.forEach { verdict ->
            // The item's own sides, unless they name no real claim on the agreeing side (made-up
            // or label ids): then the matrix's fact.
            val cluster = verdict.sides?.takeIf { it.agree.isNotEmpty() }
                ?: run.clusters.firstOrNull { it.ids.any(verdict.claimIds::contains) }
            val agreeing = (cluster?.agree ?: verdict.claimIds).mapNotNull(vendorOf::get).toSet()
            val disagreeing = cluster?.disagree.orEmpty().mapNotNull(vendorOf::get).toSet() - agreeing
            agreeing.forEach { provider ->
                add(provider) {
                    when (verdict.verdict) {
                        SUPPORTED -> it.copy(supported = it.supported + 1)
                        CONTRADICTED -> it.copy(contradicted = it.contradicted + 1)
                        else -> it.copy(noEvidence = it.noEvidence + 1)
                    }
                }
            }
            disagreeing.forEach { provider ->
                add(provider) {
                    if (verdict.verdict == SUPPORTED) it.copy(contradicted = it.contradicted + 1)
                    else it.copy(noEvidence = it.noEvidence + 1)
                }
            }
        }
        return providers.mapNotNull(totals::get)
    }

    private const val SUPPORTED = "supported"
    private const val CONTRADICTED = "contradicted"

    private fun normalized(verdict: String) = verdict.trim().lowercase().replace('_', ' ')

    /** An item with an `id` and a value naming a vendor (a blind label resolved to its item). */
    private fun claimOf(item: JsonObject): Claim? {
        val id = item.text("id") ?: return null
        val source = item.values.firstNotNullOfOrNull { (it as? JsonObject)?.takeIf { o -> o.text("vendor") != null } }
            ?: return null
        return Claim(id, source.text("vendor")!!, source.text("model").orEmpty())
    }

    private fun clusterOf(item: JsonObject): Cluster? {
        if (item["agree"] !is JsonArray && item["disagree"] !is JsonArray) return null
        return Cluster(strings(item["agree"]).toSet(), strings(item["disagree"]).toSet())
    }

    private fun strings(element: JsonElement?): List<String> = when (element) {
        is JsonPrimitive -> listOfNotNull(element.contentOrNull?.takeIf { element.isString })
        is JsonArray -> element.flatMap(::strings)
        is JsonObject -> element.values.flatMap(::strings)
        else -> emptyList()
    }

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    private fun JsonObject.int(key: String) = (this[key] as? JsonPrimitive)?.intOrNull
}

/**
 * Per-provider stats: when a saved comparison run finishes, how each vendor +
 * model's claims fared goes into the account's rows for the agent; the stats
 * endpoint sums them over a UTC date range. Test runs never get here.
 */
class ProviderStatsService(
    private val repository: ProviderStatsRepository,
    private val graphService: GraphService,
    private val logger: KLogger,
) {

    /** Records a finished run's counts; a run without claims records nothing. */
    suspend fun recordRun(customerId: String, graphId: String, runId: String, events: List<String>, recordedAt: String) {
        val run = ClaimAudit.of(events) ?: return
        val rows = ClaimAudit.counts(run).map { ProviderStatsRow(runId, recordedAt, it) }
        if (rows.isEmpty()) return
        repository.putRun(customerId, graphId, rows)
    }

    /** Totals per vendor + model for the caller's runs of an agent it can see, between two UTC dates (inclusive). */
    suspend fun totals(customerId: String, graphId: String, from: String?, to: String?): ProviderStatsResponse {
        graphService.getAgent(customerId, graphId)
        val fromDate = from?.let(::date)
        val toDate = to?.let(::date)
        requireInput(fromDate == null || toDate == null || !fromDate.isAfter(toDate), ProviderStatsMessage.STATS_FROM_AFTER_TO)
        val rows = repository.rows(
            customerId, graphId,
            fromKey = fromDate?.let { "${it}T00:00:00" },
            toKey = toDate?.let { "${it}T23:59:59.999999999Z~" },
        )
        val providers = rows.groupBy { it.counts.vendor to it.counts.model }.map { (provider, group) ->
            group.fold(ProviderClaimCounts(provider.first, provider.second)) { sum, row ->
                val c = row.counts
                sum.copy(
                    claims = sum.claims + c.claims,
                    agreed = sum.agreed + c.agreed,
                    disputed = sum.disputed + c.disputed,
                    omitted = sum.omitted + c.omitted,
                    supported = sum.supported + c.supported,
                    contradicted = sum.contradicted + c.contradicted,
                    noEvidence = sum.noEvidence + c.noEvidence,
                )
            }
        }.sortedWith(compareBy({ it.vendor }, { it.model }))
        logger.debug("Provider stats for $customerId on $graphId: ${rows.size} rows")
        return ProviderStatsResponse(
            agentId = graphId,
            from = fromDate?.toString(),
            to = toDate?.toString(),
            runs = rows.map { it.runId }.distinct().size,
            providers = providers,
        )
    }

    private fun date(value: String): LocalDate = try {
        LocalDate.parse(value.trim())
    } catch (e: DateTimeParseException) {
        throw InvalidInputException(ProviderStatsMessage.STATS_DATE_INVALID, params("value" to value), e)
    }
}
