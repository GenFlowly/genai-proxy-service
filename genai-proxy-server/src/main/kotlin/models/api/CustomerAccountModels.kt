package com.genflowly.models.api

import kotlinx.serialization.Serializable

/** One customer found by the admin lookup: their class, tier and who they are. */
@Serializable
data class AdminCustomer(
    val customerId: String,
    /** The apps this customer id signs in to (REACT_APP, ADMIN_PANEL). */
    val clients: List<String>,
    val email: String? = null,
    val username: String? = null,
    /** When the customer signed up, ISO-8601 UTC; absent on old rows. */
    val createdAt: String? = null,
    /** BYOK or PAYGO; null until the class migration reaches the account. */
    val accountClass: String? = null,
    /** FREE or PAID, for PAYGO. */
    val tier: String? = null,
    /** What the query matched: email, username or customerId. */
    val matchedBy: String,
    /** Today's and this month's counters against the FREE caps; limitReached only for PAYGO FREE. Null when unreadable. */
    val usage: PaygoUsage? = null,
)

/** GET /api/v1/admin/customers/lookup. */
@Serializable
data class AdminCustomerLookupResponse(val customers: List<AdminCustomer>)

/** PATCH /api/v1/admin/customers: the fields to change; at least one. */
@Serializable
data class PatchAdminCustomerRequest(
    /** BYOK or PAYGO. */
    val accountClass: String? = null,
    /** FREE or PAID. */
    val tier: String? = null,
)

/** The customer's class and tier after a PATCH, and how many of their profile rows took it. */
@Serializable
data class AdminCustomerClassResponse(
    val customerId: String,
    val accountClass: String? = null,
    val tier: String? = null,
    val updatedRows: Int,
)

/**
 * POST /admin/customers/{customerId}/purge-jobs/{type}/waive-vectors: why the
 * deletion job's vectors are waived (their vector DB is gone for good). Kept
 * on the job.
 */
@Serializable
data class WaivePurgeVectorsRequest(val reason: String)
