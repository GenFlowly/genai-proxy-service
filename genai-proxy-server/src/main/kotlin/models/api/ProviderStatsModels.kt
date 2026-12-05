package com.genflowly.models.api

import kotlinx.serialization.Serializable

/** How one vendor + model's claims fared in an agent's comparison runs. */
@Serializable
data class ProviderClaimCounts(
    val vendor: String,
    val model: String,
    /** Claims it made. */
    val claims: Int = 0,
    /** Facts where it stated the reference. */
    val agreed: Int = 0,
    /** Facts where it stated something different. */
    val disputed: Int = 0,
    /** Facts the other answers stated and it left out. */
    val omitted: Int = 0,
    /** Its claims about disputed facts that the evidence supported... */
    val supported: Int = 0,
    /** ... contradicted ... */
    val contradicted: Int = 0,
    /** ... or found nothing on. */
    val noEvidence: Int = 0,
)

@Serializable
data class ProviderStatsResponse(
    val agentId: String,
    /** The UTC dates asked for, inclusive; null when open-ended. */
    val from: String? = null,
    val to: String? = null,
    /** Comparison runs counted. */
    val runs: Int,
    val providers: List<ProviderClaimCounts>,
)
