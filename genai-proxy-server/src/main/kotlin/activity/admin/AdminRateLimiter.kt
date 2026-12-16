package com.genflowly.activity.admin

import java.util.concurrent.ConcurrentHashMap
import kotlin.math.ceil
import kotlin.math.min

/**
 * Token bucket per admin customer id, in process: [perMinute] requests a
 * minute on average, at most [burst] at once. Admins are few and so are the
 * instances, so no shared store. At most [maxTracked] buckets are kept; a
 * full bucket holds nothing worth keeping and goes first.
 */
class AdminRateLimiter(
    perMinute: Int = 60,
    private val burst: Int = 10,
    private val maxTracked: Int = 1_000,
    private val nanoTime: () -> Long = System::nanoTime,
) {
    private class Bucket(var tokens: Double, var updatedAt: Long)

    private val refillPerNano = perMinute / 60e9
    private val buckets = ConcurrentHashMap<String, Bucket>()

    /** 0 when [adminCustomerId] may go ahead (one token taken); otherwise the whole seconds until it may. */
    fun tryAcquire(adminCustomerId: String): Long {
        val now = nanoTime()
        if (buckets.size >= maxTracked && !buckets.containsKey(adminCustomerId)) prune(now)
        val bucket = buckets.computeIfAbsent(adminCustomerId) { Bucket(burst.toDouble(), now) }
        synchronized(bucket) {
            refill(bucket, now)
            if (bucket.tokens >= 1.0) {
                bucket.tokens -= 1.0
                return 0
            }
            return ceil((1.0 - bucket.tokens) / refillPerNano / 1e9).toLong().coerceAtLeast(1)
        }
    }

    private fun refill(bucket: Bucket, now: Long) {
        bucket.tokens = min(burst.toDouble(), bucket.tokens + (now - bucket.updatedAt) * refillPerNano)
        bucket.updatedAt = now
    }

    private fun prune(now: Long) {
        buckets.values.removeIf { bucket -> synchronized(bucket) { refill(bucket, now); bucket.tokens >= burst } }
        val excess = buckets.size - maxTracked * 9 / 10
        if (excess > 0) buckets.keys.asSequence().take(excess).toList().forEach(buckets::remove)
    }
}
