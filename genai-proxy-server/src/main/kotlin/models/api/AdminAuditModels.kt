package com.genflowly.models.api

import kotlinx.serialization.Serializable

/**
 * One admin mutation on the admin API, as the AdminAuditLog keeps it. Never
 * the request body: [bodySha256] is the SHA-256 of the JSON body with its
 * secret fields removed, absent when there was no JSON body.
 */
@Serializable
data class AdminAuditEntry(
    val adminCustomerId: String,
    /** When the response was sent, ISO-8601 UTC with millis. */
    val ts: String,
    val requestId: String,
    /** The route template, e.g. /api/v1/admin/system-api-keys/{aiVendor}. */
    val route: String,
    val method: String,
    /** What was changed (a vendor, a request type, a report, a key id); absent when the route names nothing. */
    val targetId: String? = null,
    val bodySha256: String? = null,
    val status: Int,
    /** "ok", or the message code the route answered with. */
    val outcome: String,
    /** What an audited read covered, e.g. the date range of a usage export; absent on mutations. */
    val detail: String? = null,
)

/** A page of the audit log, newest first. [nextCursor] asks for the next page; absent on the last. */
@Serializable
data class AdminAuditPage(
    val entries: List<AdminAuditEntry>,
    val nextCursor: String? = null,
)
