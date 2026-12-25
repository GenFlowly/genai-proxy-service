package com.genflowly.service

import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.PaygoMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.requireInput
import com.genflowly.models.CustomerAccount
import com.genflowly.models.api.FreeCaps
import com.genflowly.models.api.PaygoLimitsResponse
import com.genflowly.models.api.PaygoUsage
import com.genflowly.observability.Metrics
import com.genflowly.repository.CapCounters
import com.genflowly.repository.PaygoCapRepository
import com.genflowly.repository.StoredPaygoLimits
import com.genflowly.utils.TtlCache
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import org.slf4j.LoggerFactory

/** A FREE cap; [code] is the `cap` param of LIMIT_REACHED. */
enum class FreeCap(val code: String) {
    MONTHLY_USD("monthly_usd"),
    DAILY_USD("daily_usd"),
    DAILY_REQUESTS("daily_requests"),
}

/**
 * A PAYGO FREE customer is at a FREE cap until [resetsAt]. The chat routes
 * answer it with 429 and LIMIT_REACHED; to an internal generation (a
 * title, memory, a persona) it is a [NoCustomerAIKeyException], which
 * those callers already skip silently.
 */
class PaygoLimitReachedException(val cap: FreeCap, val resetsAt: Instant) :
    NoCustomerAIKeyException("FREE cap ${cap.code} reached"), HasServerMessage {
    override val serverMessage = PaygoMessage.LIMIT_REACHED
    override val params = mapOf("cap" to cap.code, "resetsAt" to resetsAt.toString())
}

/**
 * The FREE caps couldn't be checked (the counters can't be read). A PAYGO FREE customer's
 * request is refused rather than run past the caps on platform keys: the chat routes answer
 * 503 PAYGO_CAP_CHECK_UNAVAILABLE with Retry-After, and an internal generation skips, as for
 * [PaygoLimitReachedException].
 */
class PaygoCapCheckUnavailableException :
    NoCustomerAIKeyException("FREE cap check unavailable"), HasServerMessage {
    override val serverMessage = PaygoMessage.PAYGO_CAP_CHECK_UNAVAILABLE
    override val params = emptyMap<String, String>()
}

/** A cap the counters reached, and when it resets. */
data class CapReached(val cap: FreeCap, val resetsAt: Instant)

/**
 * The FREE caps: the limits admins set, each PAYGO FREE customer's
 * counters against them, and the check that stops a customer at a cap.
 *
 * With PAYGO off ([enabled], from [CustomerAccountCache.paygoEnabled]) no
 * one is capped: the check and the apps' usage return at once with no
 * read, and the caps can't be changed.
 *
 * The check costs a BYOK, PAID or unclassified customer no read at all:
 * their class comes from [CustomerAccountCache], which the auth path
 * fills. For a FREE customer it is one cached read: the counters (one
 * BatchGetItem of `cap#YYYY-MM-DD` and `cap#YYYY-MM`, 10 s per customer
 * and UTC day) and the caps (one GetItem of `#paygo-limits`, 30 s per
 * process) load at once on a miss. Counters are written after each
 * response, so a customer can pass a cap by the requests in flight and in
 * the last 10 s. A failed counter read refuses the request
 * ([PaygoCapCheckUnavailableException]): an outage of the counters must not
 * let FREE customers run uncapped on platform keys. A failed read of the
 * caps serves the defaults.
 */
class PaygoCapService(
    private val repository: PaygoCapRepository,
    private val accounts: CustomerAccountCache,
    private val clock: () -> Instant = Instant::now,
    countersTtl: Duration = Duration.ofSeconds(10),
    limitsTtl: Duration = Duration.ofSeconds(30),
    nanoTime: () -> Long = System::nanoTime,
) {
    private val logger = LoggerFactory.getLogger(PaygoCapService::class.java)

    private data class CounterKey(val customerId: String, val day: String)

    private val counters = TtlCache<CounterKey, CapCounters>(countersTtl, 50_000, nanoTime)
    private val caps = TtlCache<String, FreeCaps>(limitsTtl, 1, nanoTime)

    /** Whether PAYGO is on: off, nothing here caps anyone. */
    val enabled: Boolean get() = accounts.paygoEnabled

    /** The caps in force: the saved ones, field by field over the defaults. A failed read serves the defaults. */
    suspend fun freeCaps(): FreeCaps = caps.getOrLoad(CAPS_KEY) {
        try {
            capsOf(repository.getLimits())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("FREE caps read failed ({}); the defaults apply for now", e.javaClass.simpleName)
            DEFAULT_FREE_CAPS
        }
    } ?: DEFAULT_FREE_CAPS

    /** The caps as an admin sees them: read now, not from the cache. */
    suspend fun limits(): PaygoLimitsResponse {
        val stored = repository.getLimits()
        return PaygoLimitsResponse(
            enabled = enabled,
            free = capsOf(stored),
            defaults = DEFAULT_FREE_CAPS,
            configured = stored != null,
            updatedAt = stored?.updatedAt,
            updatedBy = stored?.updatedBy,
        )
    }

    /**
     * Saves [free] as the caps. This process applies them at once; other
     * instances within 30 s. Refused with PAYGO_DISABLED while PAYGO is off.
     */
    suspend fun saveLimits(free: FreeCaps, adminCustomerId: String): PaygoLimitsResponse {
        if (!enabled) conflict(PaygoMessage.PAYGO_DISABLED)
        requireUsd("usdPerDay", free.usdPerDay)
        requireUsd("usdPerMonth", free.usdPerMonth)
        requireInput(
            free.requestsPerDay in 0..MAX_REQUESTS,
            PaygoMessage.PAYGO_LIMIT_INVALID, "name" to "requestsPerDay", "max" to MAX_REQUESTS
        )
        val updatedAt = clock().toString()
        repository.putLimits(free, adminCustomerId, updatedAt)
        caps.put(CAPS_KEY, free)
        return PaygoLimitsResponse(
            enabled = true, free = free, defaults = DEFAULT_FREE_CAPS, configured = true,
            updatedAt = updatedAt, updatedBy = adminCustomerId,
        )
    }

    /**
     * The cap [customerId] reached, or null when they may run: always null,
     * with no read, while PAYGO is off or unless the customer is PAYGO FREE.
     * Throws [PaygoCapCheckUnavailableException] when the counters can't be read.
     */
    suspend fun check(customerId: String): CapReached? {
        if (!enabled) return null
        if (!accounts.accountOf(customerId).isCapped) return null
        val now = clock()
        return try {
            var source = "cached"
            val (used, inForce) = coroutineScope {
                val inForce = async { freeCaps() }
                val used = countersOf(customerId, now) { source = "read" }
                used to inForce.await()
            }
            val reached = reachedCap(used, inForce, now)
            Metrics.count(
                "paygo_cap_check_total", 1.0,
                "result" to if (reached == null) "allowed" else "limit_reached", "source" to source
            )
            reached
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Metrics.count("paygo_cap_check_total", 1.0, "result" to "error", "source" to "read")
            logger.warn("FREE cap check failed for customer {} ({}); the request is refused", customerId, e.javaClass.simpleName)
            throw PaygoCapCheckUnavailableException()
        }
    }

    /** Throws [PaygoLimitReachedException] when [customerId] is PAYGO FREE and at a cap. */
    suspend fun requireWithinCaps(customerId: String) {
        check(customerId)?.let { throw PaygoLimitReachedException(it.cap, it.resetsAt) }
    }

    /**
     * A PAYGO FREE customer's usage against the caps, for the apps; null for
     * any other customer, while PAYGO is off, or when the counters can't be
     * read. Shares the check's caches.
     */
    suspend fun usageFor(customerId: String, account: CustomerAccount): PaygoUsage? {
        if (!enabled || !account.isCapped) return null
        val now = clock()
        return try {
            coroutineScope {
                val inForce = async { freeCaps() }
                usageOf(countersOf(customerId, now), inForce.await(), now, capped = true)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("FREE usage read failed for customer {} ({})", customerId, e.javaClass.simpleName)
            null
        }
    }

    /**
     * Usage against the FREE caps of each of [customers], read now: one
     * BatchGetItem for all of them. Counters are kept for every customer,
     * so a BYOK or PAID customer's usage shows too, with no cap reached; so
     * does everyone's while PAYGO is off.
     */
    suspend fun currentUsage(customers: Map<String, CustomerAccount>): Map<String, PaygoUsage> {
        if (customers.isEmpty()) return emptyMap()
        val now = clock()
        return coroutineScope {
            val inForce = async { freeCaps() }
            val used = repository.getCounters(customers.keys, utcDay(now))
            val capsNow = inForce.await()
            customers.mapValues { (customerId, account) ->
                usageOf(used[customerId] ?: CapCounters.ZERO, capsNow, now, capped = enabled && account.isCapped)
            }
        }
    }

    private suspend fun countersOf(customerId: String, now: Instant, onRead: () -> Unit = {}): CapCounters {
        val day = utcDay(now)
        return counters.getOrLoad(CounterKey(customerId, day), cached = { if (!it) onRead() }) {
            repository.getCounters(listOf(customerId), day)[customerId] ?: CapCounters.ZERO
        } ?: CapCounters.ZERO
    }

    private fun requireUsd(name: String, value: Double) =
        requireInput(value.isFinite() && value >= 0.0 && value <= MAX_USD, PaygoMessage.PAYGO_LIMIT_INVALID, "name" to name, "max" to MAX_USD.toLong())

    companion object {
        /** The caps while no admin has saved any: $1.00 a day, $10.00 a month, 200 requests a day. */
        val DEFAULT_FREE_CAPS = FreeCaps(usdPerDay = 1.0, usdPerMonth = 10.0, requestsPerDay = 200)
        const val MAX_USD = 1_000_000.0
        const val MAX_REQUESTS = 1_000_000_000L
        private const val CAPS_KEY = "free"

        fun capsOf(stored: StoredPaygoLimits?) = FreeCaps(
            usdPerDay = stored?.usdPerDay ?: DEFAULT_FREE_CAPS.usdPerDay,
            usdPerMonth = stored?.usdPerMonth ?: DEFAULT_FREE_CAPS.usdPerMonth,
            requestsPerDay = stored?.requestsPerDay ?: DEFAULT_FREE_CAPS.requestsPerDay,
        )

        /** The UTC day of [now], YYYY-MM-DD: the key of its day counter. */
        fun utcDay(now: Instant): String = now.atOffset(ZoneOffset.UTC).toLocalDate().toString()

        /** The next UTC midnight after [now]. */
        fun dayResetsAt(now: Instant): Instant =
            now.atOffset(ZoneOffset.UTC).toLocalDate().plusDays(1).atStartOfDay(ZoneOffset.UTC).toInstant()

        /** Midnight UTC on the first of the month after [now]'s. */
        fun monthResetsAt(now: Instant): Instant {
            val day: LocalDate = now.atOffset(ZoneOffset.UTC).toLocalDate()
            return day.withDayOfMonth(1).plusMonths(1).atStartOfDay(ZoneOffset.UTC).toInstant()
        }

        /**
         * The cap [used] reached under [caps] at [now], or null. At the cap
         * counts as reached, so a cap of 0 stops every request. When several
         * are reached, the one that resets last wins: the customer can't run
         * before it resets.
         */
        fun reachedCap(used: CapCounters, caps: FreeCaps, now: Instant): CapReached? = when {
            used.usdMonth >= caps.usdPerMonth -> CapReached(FreeCap.MONTHLY_USD, monthResetsAt(now))
            used.usdToday >= caps.usdPerDay -> CapReached(FreeCap.DAILY_USD, dayResetsAt(now))
            used.requestsToday >= caps.requestsPerDay -> CapReached(FreeCap.DAILY_REQUESTS, dayResetsAt(now))
            else -> null
        }

        fun usageOf(used: CapCounters, caps: FreeCaps, now: Instant, capped: Boolean): PaygoUsage {
            val reached = if (capped) reachedCap(used, caps, now) else null
            val dayReset = dayResetsAt(now)
            return PaygoUsage(
                usdToday = used.usdToday,
                usdMonth = used.usdMonth,
                requestsToday = used.requestsToday,
                caps = caps,
                resetsAt = (reached?.resetsAt ?: dayReset).toString(),
                dayResetsAt = dayReset.toString(),
                monthResetsAt = monthResetsAt(now).toString(),
                limitReached = reached?.cap?.code,
            )
        }
    }
}
