package com.genflowly.config

import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondMessage
import com.genflowly.observability.Metrics
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.plugins.origin
import io.ktor.server.request.header
import io.ktor.server.request.httpMethod
import io.ktor.server.request.path
import java.net.Inet6Address
import java.net.InetAddress
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.ceil
import kotlin.math.min
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/** Paths a budget never applies to: the liveness probes and the metrics scrape. */
private val UNMETERED_PATHS = setOf("/health", "/metrics")

/**
 * A token bucket per client: [perMinute] tokens a minute, refilled evenly, at most [burst] at once;
 * a request takes one unless it says otherwise. [maxClients] bounds the buckets kept. Past it, the buckets of clients idle long enough to
 * be full again go first, since forgetting one costs that client nothing; if that isn't enough, the
 * least recently used tenth goes next. No budget is ever reset for a client still sending.
 */
class ClientRateLimiter(
    private val perMinute: Int,
    private val maxClients: Int = 100_000,
    private val nanoTime: () -> Long = System::nanoTime,
    private val burst: Double = perMinute.toDouble(),
) {
    private class Bucket(var tokens: Double, var updatedAt: Long)

    private val buckets = ConcurrentHashMap<String, Bucket>()
    private val refillPerNano = perMinute / 60_000_000_000.0
    private val pruning = AtomicBoolean(false)

    val size: Int get() = buckets.size

    /** Null when [client] may go ahead ([tokens] taken, never more than a full bucket), else the seconds until it may. */
    fun tryAcquire(client: String, tokens: Double = 1.0): Long? {
        val wanted = min(tokens, burst)
        val now = nanoTime()
        if (buckets.size >= maxClients && !buckets.containsKey(client)) prune(now)
        val bucket = buckets.computeIfAbsent(client) { Bucket(burst, now) }
        synchronized(bucket) {
            bucket.tokens = min(burst, bucket.tokens + (now - bucket.updatedAt) * refillPerNano)
            bucket.updatedAt = now
            if (bucket.tokens >= wanted) {
                bucket.tokens -= wanted
                return null
            }
            return secondsToRefill(wanted - bucket.tokens)
        }
    }

    /** The seconds until [client] may take [tokens], at least 1; takes none. */
    fun secondsUntil(client: String, tokens: Double): Long {
        val bucket = buckets[client] ?: return 1
        return synchronized(bucket) { secondsToRefill(min(tokens, burst) - bucket.tokens - (nanoTime() - bucket.updatedAt) * refillPerNano) }
    }

    private fun secondsToRefill(tokens: Double): Long = ceil(tokens / refillPerNano / 1_000_000_000.0).toLong().coerceAtLeast(1)

    /** Returns [tokens] a [tryAcquire] took for something that then wasn't done; the bucket never holds more than a full one. */
    fun giveBack(client: String, tokens: Double) {
        val bucket = buckets[client] ?: return
        synchronized(bucket) { bucket.tokens = min(burst, bucket.tokens + min(tokens, burst)) }
    }

    private fun prune(now: Long) {
        if (!pruning.compareAndSet(false, true)) return
        try {
            buckets.entries.removeIf { (_, bucket) ->
                synchronized(bucket) { bucket.tokens + (now - bucket.updatedAt) * refillPerNano >= burst }
            }
            if (buckets.size < maxClients) return
            val oldest = buckets.entries
                .map { (key, bucket) -> key to synchronized(bucket) { bucket.updatedAt } }
                .sortedBy { it.second }
                .take((maxClients / 10).coerceAtLeast(1))
            oldest.forEach { (key, _) -> buckets.remove(key) }
        } finally {
            pruning.set(false)
        }
    }
}

/**
 * The client a budget is kept for: the address fly-proxy received the connection from
 * (Fly-Client-IP, which it sets on every public request), else the socket's peer, keyed by
 * [rateLimitKey].
 */
fun ApplicationCall.rateLimitClient(): String =
    rateLimitKey(request.header("Fly-Client-IP")?.trim()?.takeIf { it.isNotEmpty() }?.take(64) ?: request.origin.remoteAddress)

private val IP_LITERAL_CHARS = Regex("^[0-9A-Fa-f:.]+$")

/**
 * The bucket an address spends from: an IPv4 address as it is, an IPv6 address by its /64,
 * since one subscriber holds a whole /64 and could otherwise walk through it. Only IP literals
 * are parsed (never a name lookup); anything else is its own bucket.
 */
fun rateLimitKey(address: String): String {
    val raw = address.trim().removePrefix("[").substringBefore(']').substringBefore('%')
    if (':' !in raw || !IP_LITERAL_CHARS.matches(raw)) return raw
    val parsed = runCatching { InetAddress.getByName(raw) }.getOrNull() ?: return raw
    if (parsed !is Inet6Address) return parsed.hostAddress
    val bytes = parsed.address
    val prefix = (0 until 8 step 2).joinToString(":") { i -> "%x".format(((bytes[i].toInt() and 0xff) shl 8) or (bytes[i + 1].toInt() and 0xff)) }
    return "$prefix::/64"
}

/**
 * Every call but the probes and CORS preflights spends one of its client's [perMinute] requests a
 * minute (RATE_LIMIT_PER_IP_PER_MINUTE); [perMinute] 0 turns the budget off. A call over it is
 * answered 429 RATE_LIMITED with Retry-After before routing, so it costs no token check, no
 * DynamoDB read and no body read. An OPTIONS request is never counted: CORS answers a preflight in
 * the same phase but doesn't end the pipeline, so this interceptor still sees it. Installed after
 * CORS, so a refused browser call carries its CORS headers and the page can read Retry-After.
 */
fun Application.configureRateLimits(perMinute: Int, limiter: ClientRateLimiter = ClientRateLimiter(perMinute)) {
    if (perMinute <= 0) {
        logger.warn { "RATE_LIMIT_PER_IP_PER_MINUTE is 0: no request budget per client" }
        return
    }
    intercept(ApplicationCallPipeline.Plugins) {
        if (call.request.httpMethod == HttpMethod.Options || call.request.path() in UNMETERED_PATHS) return@intercept
        val retryAfter = limiter.tryAcquire(call.rateLimitClient()) ?: return@intercept
        Metrics.count("http_rate_limited_total")
        call.response.headers.append(HttpHeaders.RetryAfter, retryAfter.toString())
        call.respondMessage(HttpStatusCode.TooManyRequests, GeneralMessage.RATE_LIMITED)
        finish()
    }
}
