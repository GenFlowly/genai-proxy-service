package com.genflowly.service

import com.genflowly.models.CustomerAccount
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.utils.TtlCache
import java.time.Duration

/**
 * customerId → class and tier, in memory for [ttl], for code that holds a
 * customer id but no token (a developer API key, an internal generation).
 * The auth path [remember]s every profile it reads, so a signed-in
 * customer's lookup costs nothing; a miss is one Query on `customerIdIndex`.
 * A customer id with no profile reads as [CustomerAccount.UNCLASSIFIED].
 *
 * [paygoEnabled] (PAYGO_ENABLED) is the process's PAYGO switch. Off, every
 * account comes out unclassified whatever its profile stores, keeping only
 * whether it is the admin panel's own, so every customer runs as BYOK;
 * consumers that need nothing else ask [paygoEnabled] first and skip the
 * lookup.
 */
class CustomerAccountCache(
    private val profiles: CustomerProfileRepository,
    ttl: Duration = Duration.ofSeconds(60),
    capacity: Int = 50_000,
    nanoTime: () -> Long = System::nanoTime,
    val paygoEnabled: Boolean = false,
) {
    private val cache = TtlCache<String, CustomerAccount>(ttl, capacity, nanoTime)

    suspend fun accountOf(customerId: String): CustomerAccount =
        cache.getOrLoad(customerId) { profiles.getAccount(customerId)?.let(::inForce) ?: CustomerAccount.UNCLASSIFIED }
            ?: CustomerAccount.UNCLASSIFIED

    fun remember(customerId: String, account: CustomerAccount) = cache.put(customerId, inForce(account))

    /** Drops [customerId]'s entry: this process just changed their class or tier. */
    fun forget(customerId: String) = cache.invalidate(customerId)

    /** [stored] as it applies: itself, or with PAYGO off unclassified and only [CustomerAccount.adminPanel] kept. */
    private fun inForce(stored: CustomerAccount): CustomerAccount =
        if (paygoEnabled) stored else CustomerAccount.UNCLASSIFIED.copy(adminPanel = stored.adminPanel)
}
