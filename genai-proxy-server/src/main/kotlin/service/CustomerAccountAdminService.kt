package com.genflowly.service

import com.genflowly.messages.AdminMessage
import com.genflowly.messages.PaygoMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.messages.requireInput
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.models.api.AdminCustomer
import com.genflowly.models.api.PaygoUsage
import com.genflowly.models.api.AdminCustomerClassResponse
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProfileClassRow
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import org.slf4j.LoggerFactory

/**
 * The admin Customers page: find a customer by exact email, username or
 * customer id, and change their class and tier. Every read is a key or
 * index lookup; nothing scans.
 */
class CustomerAccountAdminService(
    private val profiles: CustomerProfileRepository,
    private val profileService: CustomerProfileService,
    /** Each match's counters against the FREE caps. */
    private val paygoCaps: PaygoCapService? = null,
    /** Deletion jobs, whose vectors an admin may waive when their vector DB is gone. */
    private val purgeJobs: com.genflowly.repository.PurgeJobRepository? = null,
    private val clock: () -> java.time.Instant = java.time.Instant::now,
) {
    private val logger = LoggerFactory.getLogger(CustomerAccountAdminService::class.java)

    /** Whether PAYGO is on; off, a lookup still shows each stored class, but no class or tier can be set. */
    val paygoEnabled: Boolean get() = profileService.paygoEnabled

    /**
     * The customers [query] names, at most [MAX_MATCHES]. An email (it holds
     * an @) is one Query on `emailIndex`; anything else is tried as a
     * customer id (one Query on `customerIdIndex`) and as a username (one
     * GetItem on UsernameLookup) at once. Then one Query on
     * `customerIdIndex` per customer the id lookup didn't already read, in
     * parallel, and one BatchGetItem of every match's cap counters.
     */
    suspend fun lookup(query: String): List<AdminCustomer> = coroutineScope {
        val q = query.trim()
        requireInput(q.isNotEmpty() && q.length <= MAX_QUERY_LENGTH, PaygoMessage.PAYGO_LOOKUP_QUERY_INVALID, "max" to MAX_QUERY_LENGTH)
        val found: List<Match> = if ('@' in q) {
            profiles.findByEmail(q).map { Match(it.customerId, MATCHED_EMAIL) }
        } else {
            val byId = async {
                customerIdOf(q)?.let { id -> profiles.getProfileRows(id).takeIf { it.isNotEmpty() }?.let { Match(id, MATCHED_ID, it) } }
            }
            val byUsername = async { profiles.getUsernameOwner(q)?.let { Match(it, MATCHED_USERNAME) } }
            listOfNotNull(byId.await(), byUsername.await())
        }
        val customers = found.distinctBy { it.customerId }.take(MAX_MATCHES)
            .map { match -> async { (match.rows ?: profiles.getProfileRows(match.customerId)).toCustomer(match.customerId, match.matchedBy) } }
            .awaitAll()
            .filterNotNull()
        val usage = usageOf(customers)
        customers.map { it.copy(usage = usage[it.customerId]) }
    }

    /** The counters of every customer found, with one BatchGetItem; none when they can't be read. */
    private suspend fun usageOf(customers: List<AdminCustomer>): Map<String, PaygoUsage> {
        val caps = paygoCaps ?: return emptyMap()
        return try {
            caps.currentUsage(customers.associate { it.customerId to CustomerAccount.fromStored(it.accountClass, it.tier) })
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("FREE usage read failed for an admin lookup ({})", e.javaClass.simpleName)
            emptyMap()
        }
    }

    private data class Match(val customerId: String, val matchedBy: String, val rows: List<ProfileClassRow>? = null)

    /**
     * Sets [accountClass] and/or [tier] on every profile row of
     * [customerId]: one Query on `customerIdIndex`, then one conditional
     * UpdateItem per row. This process forgets the cached identity of each
     * row and the customer's cached class at once; other instances pick the
     * change up within a minute. Nothing global is bumped. Refused with
     * PAYGO_DISABLED, writing nothing, while PAYGO is off.
     */
    suspend fun setClass(customerId: String, accountClass: String?, tier: String?): AdminCustomerClassResponse {
        if (!paygoEnabled) conflict(PaygoMessage.PAYGO_DISABLED)
        requireInput(
            customerId.isNotBlank() && customerId.length <= MAX_CUSTOMER_ID_LENGTH,
            PaygoMessage.PAYGO_CUSTOMER_ID_INVALID, "max" to MAX_CUSTOMER_ID_LENGTH
        )
        requireInput(accountClass != null || tier != null, PaygoMessage.PAYGO_CHANGE_EMPTY)
        val newClass = accountClass?.let { AccountClass.parse(it) ?: invalidInput(PaygoMessage.PAYGO_ACCOUNT_CLASS_INVALID) }
        val newTier = tier?.let { AccountTier.parse(it) ?: invalidInput(PaygoMessage.PAYGO_TIER_INVALID) }

        val rows = profiles.getProfileRows(customerId)
        if (rows.isEmpty()) notFound(PaygoMessage.PAYGO_CUSTOMER_NOT_FOUND, "customerId" to customerId)
        var updated = 0
        try {
            for (row in rows) {
                if (profiles.setAccountClass(row.sub, row.client, customerId, newClass, newTier)) updated++
            }
        } finally {
            rows.forEach { profileService.forgetIdentity(it.sub, it.client) }
            profileService.forgetAccount(customerId)
        }
        if (updated == 0) notFound(PaygoMessage.PAYGO_CUSTOMER_NOT_FOUND, "customerId" to customerId)

        val before = rows.first()
        val resultClass = newClass?.name ?: before.accountClass
        val resultTier = newTier?.name
            ?: before.tier
            ?: AccountTier.FREE.name.takeIf { newClass == AccountClass.PAYGO }
        return AdminCustomerClassResponse(customerId, resultClass, resultTier, updated)
    }

    private fun List<ProfileClassRow>.toCustomer(customerId: String, matchedBy: String): AdminCustomer? {
        val first = firstOrNull() ?: return null
        return AdminCustomer(
            customerId = customerId,
            clients = map { it.client }.distinct(),
            email = firstNotNullOfOrNull { it.email },
            username = firstNotNullOfOrNull { it.username },
            createdAt = mapNotNull { it.createdAt }.minOrNull(),
            accountClass = first.accountClass,
            tier = first.tier,
            matchedBy = matchedBy,
        )
    }

    /** [q] as a customer id: "CU" and 12 hex digits in any case come back uppercase, anything else as typed. */
    private fun customerIdOf(q: String): String? =
        if (CUSTOMER_ID.matches(q)) q.uppercase() else q.takeIf { it.length <= MAX_CUSTOMER_ID_LENGTH }

    /**
     * Waives the vectors of [customerId]'s open deletion job of [type] (with
     * [itemId] for one conversation, note or memory) on [adminCustomerId]'s word:
     * their vector DB is gone for good. Only a job flagged vectors_unreachable
     * qualifies; it then finishes its other stages without them, and keeps
     * who waived them, when and [reason].
     */
    suspend fun waiveVectors(adminCustomerId: String, type: String, customerId: String, itemId: String?, reason: String) {
        val trimmed = reason.trim()
        requireInput(trimmed.isNotEmpty() && trimmed.length <= MAX_WAIVER_REASON, AdminMessage.ADMIN_PURGE_JOB_REASON_INVALID, "max" to MAX_WAIVER_REASON)
        val jobType = com.genflowly.repository.PurgeJobType.entries.firstOrNull { it.name == type }
            ?.takeIf { it != com.genflowly.repository.PurgeJobType.TEST_RUN }
            ?: conflict(AdminMessage.ADMIN_PURGE_JOB_NOT_WAIVABLE)
        val key = com.genflowly.repository.PurgeJobRepository.jobKey(jobType, customerId, itemId?.takeIf { it.isNotBlank() })
        val waived = purgeJobs?.waiveVectors(key, PurgeEscalation.VECTORS_UNREACHABLE, adminCustomerId, trimmed, clock()) ?: false
        if (!waived) conflict(AdminMessage.ADMIN_PURGE_JOB_NOT_WAIVABLE)
        logger.warn("Admin {} waived the vectors of deletion job {}", adminCustomerId, key)
    }

    companion object {
        const val MAX_WAIVER_REASON = 500
        const val MAX_MATCHES = 25
        /** The longest valid email address (RFC 5321). */
        const val MAX_QUERY_LENGTH = 254
        const val MAX_CUSTOMER_ID_LENGTH = 128
        const val MATCHED_EMAIL = "email"
        const val MATCHED_USERNAME = "username"
        const val MATCHED_ID = "customerId"
        private val CUSTOMER_ID = Regex("(?i)^CU[0-9A-F]{12}$")
    }
}
