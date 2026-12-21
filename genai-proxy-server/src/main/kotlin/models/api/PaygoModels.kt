package com.genflowly.models.api

import kotlinx.serialization.Serializable

/** The FREE tier's caps: LLM and embedding usage together, per UTC day and month. */
@Serializable
data class FreeCaps(
    val usdPerDay: Double,
    val usdPerMonth: Double,
    val requestsPerDay: Long,
)

/** GET and PUT /api/v1/admin/paygo-limits. */
@Serializable
data class PaygoLimitsResponse(
    /** Whether PAYGO is on (PAYGO_ENABLED). Off, no cap applies to anyone and the caps can't be changed. */
    val enabled: Boolean,
    /** The caps in force. */
    val free: FreeCaps,
    /** The caps that apply while no admin has saved any. */
    val defaults: FreeCaps,
    /** False while the defaults apply. */
    val configured: Boolean,
    /** When an admin last saved the caps, ISO-8601 UTC. */
    val updatedAt: String? = null,
    /** The admin's customer id. */
    val updatedBy: String? = null,
)

/** PUT /api/v1/admin/paygo-limits: every cap, each from 0 up. */
@Serializable
data class PutPaygoLimitsRequest(val free: FreeCaps)

/**
 * A customer's usage against the FREE caps: LLM and embedding usage
 * together, counted in UTC days and months.
 */
@Serializable
data class PaygoUsage(
    val usdToday: Double,
    val usdMonth: Double,
    val requestsToday: Long,
    val caps: FreeCaps,
    /** When the customer can run again: the reached cap's reset, else the next daily reset. ISO-8601 UTC. */
    val resetsAt: String,
    /** The next UTC midnight. */
    val dayResetsAt: String,
    /** Midnight UTC on the first of next month. */
    val monthResetsAt: String,
    /** The cap reached (daily_usd, monthly_usd or daily_requests); null under every cap or when the caps don't apply. */
    val limitReached: String? = null,
)
