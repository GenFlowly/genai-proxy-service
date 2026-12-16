package com.genflowly.service

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.test.runTest
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AuthCacheTest {

    private var now = 0L
    private val identity = AuthIdentity("CU-1", accountClass = "PAYGO", tier = "FREE", isAdmin = false)

    private fun cache(capacity: Int = 50_000) = AuthCache(Duration.ofSeconds(60), capacity) { now }

    @Test
    fun `an entry lives for the ttl and no longer`() {
        val cache = cache()
        cache.put("sub", "REACT_APP", identity)

        now += Duration.ofSeconds(59).toNanos()
        assertEquals(identity, cache.get("sub", "REACT_APP"))
        now += Duration.ofSeconds(1).toNanos()
        assertNull(cache.get("sub", "REACT_APP"))
    }

    @Test
    fun `each app's account is its own entry`() {
        val cache = cache()
        cache.put("sub", "REACT_APP", identity)
        assertNull(cache.get("sub", "ADMIN_PANEL"))
    }

    @Test
    fun `a missing profile is read again on the next call`() = runTest {
        val cache = cache()
        val loads = AtomicInteger()

        assertNull(cache.getOrLoad("sub", "ADMIN_PANEL", load = { loads.incrementAndGet(); null }))
        assertEquals(identity, cache.getOrLoad("sub", "ADMIN_PANEL", load = { loads.incrementAndGet(); identity }))
        assertEquals(identity, cache.getOrLoad("sub", "ADMIN_PANEL", load = { error("not read again") }))
        assertEquals(2, loads.get())
    }

    @Test
    fun `concurrent misses share one read`() = runTest {
        val cache = cache()
        val loads = AtomicInteger()
        val gate = CompletableDeferred<Unit>()

        val callers = List(20) {
            async { cache.getOrLoad("sub", "REACT_APP", load = { loads.incrementAndGet(); gate.await(); identity }) }
        }
        testScheduler.advanceUntilIdle()
        gate.complete(Unit)

        assertTrue(callers.awaitAll().all { it == identity })
        assertEquals(1, loads.get())
    }

    @Test
    fun `a failed read is not cached and the next caller reads again`() = runTest {
        val cache = cache()
        assertFailsWith<IllegalStateException> {
            cache.getOrLoad("sub", "REACT_APP", load = { error("ddb down") })
        }
        assertEquals(identity, cache.getOrLoad("sub", "REACT_APP", load = { identity }))
    }

    @Test
    fun `invalidating a profile drops it and the sub-only entry`() {
        val cache = cache()
        cache.put("sub", "REACT_APP", identity)
        cache.put("sub", AuthCache.ANY_CLIENT, identity)
        cache.put("sub", "ADMIN_PANEL", identity)

        cache.invalidate("sub", "REACT_APP")

        assertNull(cache.get("sub", "REACT_APP"))
        assertNull(cache.get("sub", AuthCache.ANY_CLIENT))
        assertEquals(identity, cache.get("sub", "ADMIN_PANEL"))
    }

    @Test
    fun `the cache never grows past its capacity`() {
        val cache = cache(capacity = 100)
        repeat(1_000) { cache.put("sub-$it", "REACT_APP", identity) }
        assertTrue(cache.size <= 100, "size ${cache.size}")
        assertEquals(identity, cache.get("sub-999", "REACT_APP"))
    }

    @Test
    fun `expired entries are evicted before live ones`() {
        val cache = cache(capacity = 10)
        repeat(9) { cache.put("old-$it", "REACT_APP", identity) }
        now += Duration.ofSeconds(61).toNanos()
        cache.put("live-1", "REACT_APP", identity)
        cache.put("live-2", "REACT_APP", identity)

        assertEquals(2, cache.size)
    }
}
