package com.genflowly.models

import com.genflowly.utils.SecretRedaction
import kotlinx.serialization.Serializable

/** What a platform key is for. Each kind is one partition of the SystemApiKeys kindIndex. */
@Serializable
enum class SystemKeyKind {
    LLM,
    EMBEDDING,
    VECTOR_DB,
    CONNECTOR;

    companion object {
        fun parse(value: String): SystemKeyKind? = entries.firstOrNull { it.name.equals(value.trim(), ignoreCase = true) }
    }
}

/**
 * Who a platform key serves. A PAYGO FREE customer uses FREE or ANY keys, a
 * PAID one PAID or ANY. As a selection tier, ANY (the admin panel's own
 * account) may use every key.
 */
@Serializable
enum class SystemKeyTier {
    FREE,
    PAID,
    ANY;

    /** Whether a customer on this tier may use a key of tier [keyTier]. */
    fun mayUse(keyTier: SystemKeyTier): Boolean = this == ANY || keyTier == ANY || keyTier == this

    companion object {
        fun parse(value: String): SystemKeyTier? = entries.firstOrNull { it.name.equals(value.trim(), ignoreCase = true) }
    }
}

/**
 * A platform key's lifecycle. ACTIVE and RETIRING keys serve traffic, ACTIVE
 * first. STANDBY is parked by an admin, INVALID was rejected by the vendor,
 * RETIRED is never used again and keeps its usage history.
 */
@Serializable
enum class SystemKeyStatus {
    ACTIVE,
    STANDBY,
    RETIRING,
    RETIRED,
    INVALID;

    val selectable: Boolean get() = this == ACTIVE || this == RETIRING
}

/**
 * One row of SystemApiKeys. [encryptedKey] is the KMS ciphertext and never
 * leaves the server; [keyLast4] is the only visible part of the key.
 * Timestamps are UTC ISO-8601.
 */
data class SystemApiKey(
    val keyId: String,
    val kind: SystemKeyKind,
    /** The provider id: lowercase, as the retrieval server names it (openai, anthropic, voyage, ...). */
    val aiVendor: String,
    val label: String,
    val keyLast4: String,
    val encryptedKey: String,
    val tier: SystemKeyTier,
    val status: SystemKeyStatus,
    val retireAt: String? = null,
    val lockedModel: String? = null,
    val validatedAt: String? = null,
    val lastUsedAt: String? = null,
    val invalidAt: String? = null,
    val invalidReason: String? = null,
    /** Set on rows the boot migration copied from SystemVendorApiKeys. */
    val migratedFrom: String? = null,
    val createdAt: String? = null,
    val createdBy: String? = null,
    val updatedAt: String? = null,
    val updatedBy: String? = null,
    /** VECTOR_DB: the cluster's endpoint, KMS ciphertext; [encryptedKey] is its token. */
    val encryptedEndpoint: String? = null,
    /** VECTOR_DB: the endpoint's host with its middle elided, the only visible part of it. */
    val endpointHint: String? = null,
    /** VECTOR_DB: customers assigned to the cluster, kept with ADD by whoever assigns or releases one. */
    val assignedCustomers: Long = 0,
    /** VECTOR_DB: collections and rows the daily heartbeat (or a validation) last counted, and when. */
    val collectionCount: Long? = null,
    val rowCount: Long? = null,
    val capacityCheckedAt: String? = null,
) {
    val kindSort: String get() = kindSortOf(aiVendor, status, keyId)

    override fun toString(): String =
        "SystemApiKey(keyId=$keyId, kind=$kind, aiVendor=$aiVendor, label=$label, tier=$tier, status=$status, " +
            "lockedModel=$lockedModel, retireAt=$retireAt)"

    companion object {
        /** The kindIndex sort key: vendor, then status, then id. */
        fun kindSortOf(aiVendor: String, status: SystemKeyStatus, keyId: String) = "$aiVendor#${status.name}#$keyId"
    }
}

/** Tokens, requests and dollars on one platform key over a window. */
@Serializable
data class SystemApiKeyUsageTotals(
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val cacheReadTokens: Long = 0,
    val cacheWriteTokens: Long = 0,
    val requestCount: Long = 0,
    val costUsd: Double = 0.0,
) {
    operator fun plus(other: SystemApiKeyUsageTotals) = SystemApiKeyUsageTotals(
        inputTokens + other.inputTokens,
        outputTokens + other.outputTokens,
        cacheReadTokens + other.cacheReadTokens,
        cacheWriteTokens + other.cacheWriteTokens,
        requestCount + other.requestCount,
        costUsd + other.costUsd,
    )
}

/** A key's usage on the admin list: the last 30 UTC days and the UTC month so far, today included. */
@Serializable
data class SystemApiKeyUsageSummary(
    val last30Days: SystemApiKeyUsageTotals = SystemApiKeyUsageTotals(),
    val monthToDate: SystemApiKeyUsageTotals = SystemApiKeyUsageTotals(),
)

/** A platform key as the admin API shows it: never the key, only its last four characters. */
@Serializable
data class SystemApiKeyView(
    val keyId: String,
    val kind: SystemKeyKind,
    val aiVendor: String,
    val label: String,
    val keyLast4: String,
    val tier: SystemKeyTier,
    val status: SystemKeyStatus,
    val lockedModel: String? = null,
    val retireAt: String? = null,
    val validatedAt: String? = null,
    val lastUsedAt: String? = null,
    val invalidAt: String? = null,
    val invalidReason: String? = null,
    val createdAt: String? = null,
    val createdBy: String? = null,
    val updatedAt: String? = null,
    val updatedBy: String? = null,
    /** On the list: the last 30 days and the month so far. Absent on single-key responses. */
    val usage: SystemApiKeyUsageSummary? = null,
    /** VECTOR_DB only: the endpoint's host with its middle elided. */
    val endpointHint: String? = null,
    /** VECTOR_DB only: customers whose vectors live on the cluster. */
    val assignedCustomers: Long? = null,
    val collectionCount: Long? = null,
    val rowCount: Long? = null,
    val capacityCheckedAt: String? = null,
)

/** The longest invalidReason the admin view shows: the stored cap. */
private const val MAX_SHOWN_REASON_LENGTH = 300

/** The admin view of this row. invalidReason is redacted again on the way out, since a row may hold vendor text from any writer. */
fun SystemApiKey.toView(usage: SystemApiKeyUsageSummary? = null) = SystemApiKeyView(
    keyId = keyId,
    kind = kind,
    aiVendor = aiVendor,
    label = label,
    keyLast4 = keyLast4,
    tier = tier,
    status = status,
    lockedModel = lockedModel,
    retireAt = retireAt,
    validatedAt = validatedAt,
    lastUsedAt = lastUsedAt,
    invalidAt = invalidAt,
    invalidReason = SecretRedaction.redact(invalidReason, maxLength = MAX_SHOWN_REASON_LENGTH),
    createdAt = createdAt,
    createdBy = createdBy,
    updatedAt = updatedAt,
    updatedBy = updatedBy,
    usage = usage,
    endpointHint = endpointHint,
    assignedCustomers = assignedCustomers.takeIf { kind == SystemKeyKind.VECTOR_DB },
    collectionCount = collectionCount,
    rowCount = rowCount,
    capacityCheckedAt = capacityCheckedAt,
)

@Serializable
data class SystemApiKeyVendorGroup(
    val aiVendor: String,
    val keys: List<SystemApiKeyView>,
)

@Serializable
data class SystemApiKeyKindGroup(
    val kind: SystemKeyKind,
    val vendors: List<SystemApiKeyVendorGroup>,
)

/**
 * GET /admin/system-api-keys: the keys grouped by kind, then vendor. Without
 * `?kind=` every kind is listed and [apiKeyStatuses] carries the per-vendor
 * LLM status the old System API keys page reads; it goes with that page.
 */
@Serializable
data class SystemApiKeyListResponse(
    val kinds: List<SystemApiKeyKindGroup>,
    val apiKeyStatuses: List<SystemVendorApiKeyInfo>? = null,
)

/**
 * POST /admin/system-api-keys. The kind decides which vendors and models are
 * accepted. A VECTOR_DB cluster also sends its [endpoint], and [apiKey] is
 * its token; both are secrets.
 */
@Serializable
data class CreateSystemApiKeyRequest(
    val kind: String,
    val aiVendor: String,
    val apiKey: String,
    val label: String? = null,
    val tier: String = SystemKeyTier.ANY.name,
    val lockedModel: String? = null,
    val endpoint: String? = null,
) {
    override fun toString(): String =
        "CreateSystemApiKeyRequest(kind=$kind, aiVendor=$aiVendor, apiKey=***, label=$label, tier=$tier, " +
            "lockedModel=$lockedModel, endpoint=${if (endpoint == null) null else "***"})"
}

/** PATCH /admin/system-api-keys/{keyId}: only the fields present change; `lockedModel: null` removes the lock. */
data class SystemApiKeyPatch(
    val label: String? = null,
    val tier: String? = null,
    val lockedModelSet: Boolean = false,
    val lockedModel: String? = null,
    val status: String? = null,
) {
    val isEmpty: Boolean get() = label == null && tier == null && !lockedModelSet && status == null
}

/**
 * POST /admin/system-api-keys/{keyId}/rotate. A VECTOR_DB cluster's token is
 * replaced on the same row (its customers stay assigned to it), so
 * [graceDays] doesn't apply to it.
 */
@Serializable
data class RotateSystemApiKeyRequest(
    val apiKey: String,
    /** Days the replaced key keeps serving as RETIRING; 0 retires it at once. Defaults to 7. */
    val graceDays: Int? = null,
) {
    override fun toString(): String = "RotateSystemApiKeyRequest(apiKey=***, graceDays=$graceDays)"
}

@Serializable
data class RetireSystemApiKeyRequest(
    /** RETIRED at once instead of RETIRING for the grace period. */
    val now: Boolean = false,
    val graceDays: Int? = null,
)

@Serializable
data class RotateSystemApiKeyResponse(
    /** The new ACTIVE key. */
    val key: SystemApiKeyView,
    /** The key it replaced: RETIRING until the grace period ends, or RETIRED. */
    val previous: SystemApiKeyView,
)

@Serializable
data class ValidateSystemApiKeyResponse(
    val key: SystemApiKeyView,
    val valid: Boolean,
    /** The vendor's reason when it rejected the key. */
    val detail: String? = null,
)

@Serializable
data class SystemApiKeyUsageDay(
    val date: String,
    val totals: SystemApiKeyUsageTotals,
)

@Serializable
data class SystemApiKeyModelUsage(
    val model: String,
    val totals: SystemApiKeyUsageTotals,
)

/** GET /admin/system-api-keys/{keyId}/usage: one row per UTC day of the window, oldest first, zeros included. */
@Serializable
data class SystemApiKeyUsageResponse(
    val keyId: String,
    val days: Int,
    val from: String,
    val to: String,
    val totals: SystemApiKeyUsageTotals,
    val daily: List<SystemApiKeyUsageDay>,
    val byModel: List<SystemApiKeyModelUsage>,
)
