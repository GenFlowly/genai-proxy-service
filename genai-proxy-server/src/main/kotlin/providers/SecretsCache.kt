package com.genflowly.providers

import com.genflowly.observability.Metrics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.slf4j.MDCContext
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.Base64
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes

/**
 * Process-local cache of KMS-decrypted secrets. Every [KMSProvider.decrypt]
 * reads through it, so a secret costs one KMS Decrypt per [ttl] per process
 * instead of one per request.
 *
 * - Key: the SHA-256 of the ciphertext, so a dump of the map reveals no
 *   ciphertext. A stored or rotated secret has a new ciphertext and simply
 *   misses; nothing needs invalidating, and a deleted key is refused upstream
 *   before anything is decrypted.
 * - Value: the plaintext in a [CharArray], zeroed when the entry expires or is
 *   evicted. Each read hands the caller a fresh String.
 * - [ttl] counts from the Decrypt, not from the last read, and at
 *   [maxEntries] the oldest entry goes first, so insertion order is expiry
 *   order.
 * - Concurrent misses for one ciphertext share a single Decrypt (single
 *   flight). It runs on [scope], so a caller cancelled mid-flight does not
 *   fail the others waiting on it.
 * - A failed Decrypt is never cached: every caller waiting on it gets the
 *   error, and the next call tries again.
 * - Nothing is written anywhere or logged; the map lives in this process only.
 *
 * Metrics: `kms_decrypt_total{result}` where `miss` and `error` are the
 * Decrypt calls actually made and `hit` is a read served from memory
 * (including a caller that joined an in-flight Decrypt);
 * `secrets_cache_entries` is the live entry count (see [size]).
 */
class SecretsCache(
    private val scope: CoroutineScope,
    private val ttl: Duration = DEFAULT_TTL,
    private val maxEntries: Int = DEFAULT_MAX_ENTRIES,
    private val nanoClock: () -> Long = System::nanoTime,
) {
    private class Entry(val plaintext: CharArray, val expiresAtNanos: Long)

    private val lock = Any()
    private val entries = LinkedHashMap<String, Entry>()
    private val inFlight = HashMap<String, Deferred<String>>()

    /**
     * The plaintext for [ciphertext]: from memory when an entry younger than
     * [ttl] exists, otherwise from [decrypt] (the raw UTF-8 plaintext bytes,
     * which are zeroed once copied), shared with every concurrent caller
     * asking for the same ciphertext.
     */
    suspend fun getOrDecrypt(ciphertext: String, decrypt: suspend () -> ByteArray): String {
        val key = keyOf(ciphertext)
        var joined = false
        val flight = synchronized(lock) {
            purgeExpired(nanoClock())
            entries[key]?.let { entry ->
                val cached = String(entry.plaintext)
                countDecrypt(RESULT_HIT)
                return cached
            }
            inFlight[key]?.also { joined = true } ?: newFlight(key, decrypt)
        }
        flight.start()
        val value = flight.await()
        if (joined) countDecrypt(RESULT_HIT)
        return value
    }

    /** Live entries after dropping the expired ones; backs `secrets_cache_entries`. */
    fun size(): Int = synchronized(lock) {
        purgeExpired(nanoClock())
        entries.size
    }

    /** Drops and zeroes every expired entry; returns how many. */
    fun purgeExpired(): Int = synchronized(lock) { purgeExpired(nanoClock()) }

    /**
     * Purges expired entries every [interval] on [scope], so an idle process
     * does not keep expired plaintext until its next decrypt.
     */
    fun startSweeper(interval: Duration = SWEEP_INTERVAL): Job = scope.launch {
        while (isActive) {
            delay(interval)
            purgeExpired()
        }
    }

    /** The cached plaintext buffer for [ciphertext], for tests that check it is zeroed. */
    internal fun bufferForTest(ciphertext: String): CharArray? =
        synchronized(lock) { entries[keyOf(ciphertext)]?.plaintext }

    /**
     * Registers a not-yet-started Decrypt for [key]; the caller starts it
     * after releasing [lock]. Must be called holding [lock].
     */
    private fun newFlight(key: String, decrypt: suspend () -> ByteArray): Deferred<String> {
        val flight = scope.async(MDCContext(), CoroutineStart.LAZY) { load(key, decrypt) }
        inFlight[key] = flight
        flight.invokeOnCompletion { synchronized(lock) { inFlight.remove(key, flight) } }
        return flight
    }

    private suspend fun load(key: String, decrypt: suspend () -> ByteArray): String {
        val plaintext = try {
            utf8Chars(decrypt())
        } catch (e: CancellationException) {
            throw e
        } catch (t: Throwable) {
            countDecrypt(RESULT_ERROR)
            throw t
        }
        val value = String(plaintext)
        synchronized(lock) { store(key, plaintext) }
        countDecrypt(RESULT_MISS)
        return value
    }

    /** Must be called holding [lock]. */
    private fun store(key: String, plaintext: CharArray) {
        entries.remove(key)?.plaintext?.wipe()
        entries[key] = Entry(plaintext, nanoClock() + ttl.inWholeNanoseconds)
        val eldest = entries.values.iterator()
        while (entries.size > maxEntries && eldest.hasNext()) {
            val entry = eldest.next()
            eldest.remove()
            entry.plaintext.wipe()
        }
    }

    /** Must be called holding [lock]. */
    private fun purgeExpired(now: Long): Int {
        var purged = 0
        val oldestFirst = entries.values.iterator()
        while (oldestFirst.hasNext()) {
            val entry = oldestFirst.next()
            if (now - entry.expiresAtNanos < 0) break
            oldestFirst.remove()
            entry.plaintext.wipe()
            purged++
        }
        return purged
    }

    private fun countDecrypt(result: String) =
        Metrics.count(METRIC_DECRYPT_TOTAL, 1.0, "result" to result)

    companion object {
        val DEFAULT_TTL: Duration = 15.minutes
        const val DEFAULT_MAX_ENTRIES = 5_000
        val SWEEP_INTERVAL: Duration = 1.minutes

        const val METRIC_DECRYPT_TOTAL = "kms_decrypt_total"
        const val METRIC_ENTRIES = "secrets_cache_entries"
        private const val RESULT_HIT = "hit"
        private const val RESULT_MISS = "miss"
        private const val RESULT_ERROR = "error"

        private fun keyOf(ciphertext: String): String =
            Base64.getEncoder().encodeToString(
                MessageDigest.getInstance("SHA-256").digest(ciphertext.toByteArray(Charsets.UTF_8))
            )

        /** Decodes UTF-8 into a fresh array, zeroing the source bytes and the decoder's buffer. */
        private fun utf8Chars(bytes: ByteArray): CharArray {
            val decoded = Charsets.UTF_8.decode(ByteBuffer.wrap(bytes))
            val chars = CharArray(decoded.remaining())
            decoded.get(chars)
            if (decoded.hasArray()) decoded.array().wipe()
            bytes.fill(0)
            return chars
        }

        private fun CharArray.wipe() = fill('\u0000')
    }
}
