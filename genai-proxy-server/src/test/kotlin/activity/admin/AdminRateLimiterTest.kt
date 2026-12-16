package com.genflowly.activity.admin

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class AdminRateLimiterTest {

    private var now = 0L
    private val second = 1_000_000_000L

    @Test
    fun `ten at once, then one a second`() {
        val limiter = AdminRateLimiter(perMinute = 60, burst = 10) { now }

        repeat(10) { assertEquals(0, limiter.tryAcquire("CU-1")) }
        assertEquals(1, limiter.tryAcquire("CU-1"))

        now += second / 2
        assertEquals(1, limiter.tryAcquire("CU-1"))
        now += second / 2
        assertEquals(0, limiter.tryAcquire("CU-1"))
        assertEquals(1, limiter.tryAcquire("CU-1"))
    }

    @Test
    fun `sixty a minute on average`() {
        val limiter = AdminRateLimiter(perMinute = 60, burst = 10) { now }
        var allowed = 0
        repeat(600) {
            if (limiter.tryAcquire("CU-1") == 0L) allowed++
            now += second / 10
        }
        // The burst of 10, then one a second over the 59.9 seconds simulated.
        assertTrue(allowed in 68..70, "allowed $allowed")
    }

    @Test
    fun `each admin has their own bucket`() {
        val limiter = AdminRateLimiter(perMinute = 60, burst = 1) { now }
        assertEquals(0, limiter.tryAcquire("CU-1"))
        assertEquals(0, limiter.tryAcquire("CU-2"))
        assertEquals(1, limiter.tryAcquire("CU-1"))
    }

    @Test
    fun `idle buckets are dropped when the tracked set is full`() {
        val limiter = AdminRateLimiter(perMinute = 60, burst = 2, maxTracked = 10) { now }
        repeat(10) { limiter.tryAcquire("CU-$it") }
        now += 10 * second
        // Every bucket refilled: a new admin evicts them instead of growing the map.
        assertEquals(0, limiter.tryAcquire("CU-new"))
        repeat(100) { limiter.tryAcquire("CU-x$it") }
        assertEquals(0, limiter.tryAcquire("CU-new"))
    }
}
