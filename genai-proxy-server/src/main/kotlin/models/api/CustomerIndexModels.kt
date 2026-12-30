package com.genflowly.models.api

import kotlinx.serialization.Serializable

/** GET /admin/customers/{targetCustomerId}/index. */
@Serializable
data class AdminCustomerIndexResponse(
    /** Whether the stage has an index. */
    val setUp: Boolean,
    /** The customer hasn't asked yet for their items of another model's family to be embedded again; until then nobody may. */
    val olderItemsUndecided: Boolean = false,
    val status: CustomerIndexStatus? = null,
)

/**
 * What the index says of a customer (encoding-server/development.md, "What the admin panel gets through the proxy"): counts,
 * times and codes. Whatever else it may answer stays here, so no item's id or text can reach the panel. Times are in UTC.
 */
@Serializable
data class CustomerIndexStatus(val at: String, val kinds: Map<String, Kind>, val holds: List<Hold> = emptyList(), val workers: Map<String, Run?> = emptyMap()) {
    @Serializable
    data class Kind(val mode: String, val pending: Int, val submitted: Int, val overdue: Int, val parked: Int, val oldestAt: String? = null)

    @Serializable
    data class Hold(val code: String, val waits: Int, val until: String)

    @Serializable
    data class Run(val at: String, val result: String, val code: String? = null)
}

/** POST /admin/customers/{targetCustomerId}/index/reindex: one kind of item, or all of them. */
@Serializable
data class ReindexCustomerRequest(val kind: String? = null)
