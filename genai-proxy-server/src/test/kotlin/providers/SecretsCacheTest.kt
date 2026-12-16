package providers

import com.genflowly.observability.Metrics
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.SecretsCache
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import mu.KotlinLogging
import software.amazon.awssdk.core.SdkBytes
import software.amazon.awssdk.services.kms.KmsClient
import software.amazon.awssdk.services.kms.model.DecryptRequest
import software.amazon.awssdk.services.kms.model.DecryptResponse
import software.amazon.awssdk.services.kms.model.KmsException
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

class SecretsCacheTest {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var registry: PrometheusMeterRegistry
    private var nowNanos = 0L

    private fun cache(maxEntries: Int = 5_000) =
        SecretsCache(scope = scope, maxEntries = maxEntries, nanoClock = { nowNanos })

    private fun countingLoader(plaintext: String, calls: AtomicInteger): suspend () -> ByteArray = {
        calls.incrementAndGet()
        plaintext.toByteArray(Charsets.UTF_8)
    }

    private fun decrypts(result: String): Double =
        registry.find(SecretsCache.METRIC_DECRYPT_TOTAL).tag("result", result).counter()?.count() ?: 0.0

    @BeforeTest
    fun freshRegistry() {
        registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)
        Metrics.init(registry, service = "test-svc")
    }

    @AfterTest
    fun stopScope() = scope.cancel()

    @Test
    fun `a miss decrypts once and the next read is a hit`() = runBlocking {
        val cache = cache()
        val calls = AtomicInteger()

        assertEquals("sk-one", cache.getOrDecrypt("ct-1", countingLoader("sk-one", calls)))
        assertEquals("sk-one", cache.getOrDecrypt("ct-1", countingLoader("sk-one", calls)))

        assertEquals(1, calls.get())
        assertEquals(1.0, decrypts("miss"))
        assertEquals(1.0, decrypts("hit"))
    }

    @Test
    fun `a different ciphertext is a separate entry`() = runBlocking {
        val cache = cache()
        val calls = AtomicInteger()

        assertEquals("sk-old", cache.getOrDecrypt("ct-old", countingLoader("sk-old", calls)))
        assertEquals("sk-new", cache.getOrDecrypt("ct-new", countingLoader("sk-new", calls)))

        assertEquals(2, calls.get())
        assertEquals(2, cache.size())
    }

    @Test
    fun `an entry expires after the TTL and its buffer is zeroed`() = runBlocking {
        val cache = cache()
        val calls = AtomicInteger()
        cache.getOrDecrypt("ct-1", countingLoader("sk-one", calls))
        val buffer = assertNotNull(cache.bufferForTest("ct-1"))

        nowNanos += (15.minutes - 1.seconds).inWholeNanoseconds
        cache.getOrDecrypt("ct-1", countingLoader("sk-one", calls))
        assertEquals(1, calls.get())

        nowNanos += 1.seconds.inWholeNanoseconds
        assertEquals(1, cache.purgeExpired())
        assertTrue(buffer.all { it == '\u0000' })
        assertNull(cache.bufferForTest("ct-1"))

        assertEquals("sk-one", cache.getOrDecrypt("ct-1", countingLoader("sk-one", calls)))
        assertEquals(2, calls.get())
    }

    @Test
    fun `an expired entry is dropped on the next read without a sweep`() = runBlocking {
        val cache = cache()
        val calls = AtomicInteger()
        cache.getOrDecrypt("ct-1", countingLoader("sk-one", calls))
        val buffer = assertNotNull(cache.bufferForTest("ct-1"))

        nowNanos += 15.minutes.inWholeNanoseconds
        cache.getOrDecrypt("ct-2", countingLoader("sk-two", calls))

        assertTrue(buffer.all { it == '\u0000' })
        assertEquals(1, cache.size())
    }

    @Test
    fun `over capacity the oldest entry is evicted and zeroed`() = runBlocking {
        val cache = cache(maxEntries = 2)
        val calls = AtomicInteger()
        cache.getOrDecrypt("ct-1", countingLoader("sk-one", calls))
        val oldest = assertNotNull(cache.bufferForTest("ct-1"))
        cache.getOrDecrypt("ct-2", countingLoader("sk-two", calls))
        cache.getOrDecrypt("ct-3", countingLoader("sk-three", calls))

        assertEquals(2, cache.size())
        assertNull(cache.bufferForTest("ct-1"))
        assertTrue(oldest.all { it == '\u0000' })
        assertEquals("sk-two", cache.getOrDecrypt("ct-2", countingLoader("sk-two", calls)))
        assertEquals(3, calls.get())

        cache.getOrDecrypt("ct-1", countingLoader("sk-one", calls))
        assertEquals(4, calls.get())
    }

    @Test
    fun `the decrypted bytes are zeroed once copied`() = runBlocking {
        val cache = cache()
        val raw = "sk-one".toByteArray(Charsets.UTF_8)

        assertEquals("sk-one", cache.getOrDecrypt("ct-1") { raw })
        assertTrue(raw.all { it == 0.toByte() })
    }

    @Test
    fun `concurrent misses for one ciphertext share one decrypt`() = runBlocking {
        val cache = cache()
        val calls = AtomicInteger()
        val gate = CompletableDeferred<Unit>()
        val loader: suspend () -> ByteArray = {
            calls.incrementAndGet()
            gate.await()
            "sk-one".toByteArray(Charsets.UTF_8)
        }

        val readers = (1..50).map { async(Dispatchers.Default) { cache.getOrDecrypt("ct-1", loader) } }
        withTimeout(5_000) { while (calls.get() == 0) yield() }
        gate.complete(Unit)

        assertEquals(List(50) { "sk-one" }, readers.awaitAll())
        assertEquals(1, calls.get())
        assertEquals(1.0, decrypts("miss"))
        assertEquals(49.0, decrypts("hit"))
    }

    @Test
    fun `a failed decrypt reaches every waiter and is not cached`() = runBlocking {
        val cache = cache()
        val calls = AtomicInteger()
        val gate = CompletableDeferred<Unit>()
        val failing: suspend () -> ByteArray = {
            calls.incrementAndGet()
            gate.await()
            throw IllegalStateException("kms unavailable")
        }

        // Readers run on this runBlocking thread: one yield lets each reach its
        // await, so all ten are waiting on the same Decrypt when it fails.
        val readers = (1..10).map { async { runCatching { cache.getOrDecrypt("ct-1", failing) } } }
        yield()
        gate.complete(Unit)

        val results = readers.awaitAll()
        assertTrue(results.all { it.exceptionOrNull() is IllegalStateException })
        assertEquals(1, calls.get())
        assertEquals(1.0, decrypts("error"))
        assertEquals(0, cache.size())

        assertEquals("sk-one", cache.getOrDecrypt("ct-1", countingLoader("sk-one", calls)))
        assertEquals(2, calls.get())
        assertEquals(1.0, decrypts("miss"))
    }

    @Test
    fun `a cancelled caller does not fail the others waiting on its decrypt`() = runBlocking {
        val cache = cache()
        val gate = CompletableDeferred<Unit>()
        val started = CompletableDeferred<Unit>()
        val loader: suspend () -> ByteArray = {
            started.complete(Unit)
            gate.await()
            "sk-one".toByteArray(Charsets.UTF_8)
        }

        val first = launch(Dispatchers.Default) { cache.getOrDecrypt("ct-1", loader) }
        started.await()
        val second = async(Dispatchers.Default) { cache.getOrDecrypt("ct-1", loader) }
        first.cancelAndJoin()
        gate.complete(Unit)

        assertEquals("sk-one", second.await())
        assertEquals(1, cache.size())
    }

    @Test
    fun `entries are keyed by the SHA-256 of the ciphertext, never the ciphertext`() = runBlocking {
        val cache = cache()
        cache.getOrDecrypt("ct-secret-blob") { "sk-one".toByteArray(Charsets.UTF_8) }

        val field = SecretsCache::class.java.getDeclaredField("entries").apply { isAccessible = true }
        val keys = (field.get(cache) as Map<*, *>).keys
        val expected = Base64.getEncoder().encodeToString(
            MessageDigest.getInstance("SHA-256").digest("ct-secret-blob".toByteArray(Charsets.UTF_8))
        )
        assertEquals(setOf(expected), keys)
        assertFalse(keys.any { (it as String).contains("ct-secret-blob") })
    }

    @Test
    fun `the entries gauge reports the live entry count`() = runBlocking {
        val cache = cache()
        Metrics.gauge(SecretsCache.METRIC_ENTRIES, cache) { it.size().toDouble() }
        cache.getOrDecrypt("ct-1") { "sk-one".toByteArray(Charsets.UTF_8) }
        cache.getOrDecrypt("ct-2") { "sk-two".toByteArray(Charsets.UTF_8) }

        val scraped = registry.scrape()
        assertContains(scraped, "secrets_cache_entries{service=\"test-svc\"} 2.0")
        assertContains(scraped, "kms_decrypt_total{result=\"miss\",service=\"test-svc\"} 2.0")
        assertFalse(scraped.contains("ct-1"))
        assertFalse(scraped.contains("sk-one"))
    }

    @Test
    fun `KMSProvider decrypts a ciphertext once and serves repeats from the cache`() = runBlocking {
        val kmsClient = mockk<KmsClient>()
        every { kmsClient.decrypt(any<DecryptRequest>()) } answers {
            val blob = firstArg<DecryptRequest>().ciphertextBlob().asUtf8String()
            DecryptResponse.builder().plaintext(SdkBytes.fromUtf8String("plain:$blob")).build()
        }
        val provider = KMSProvider(kmsClient, KotlinLogging.logger {}, "test-key", cache())
        val ciphertext = Base64.getEncoder().encodeToString("blob-1".toByteArray())

        repeat(3) { assertEquals("plain:blob-1", provider.decrypt(ciphertext)) }
        assertEquals(
            "plain:blob-2",
            provider.decrypt(Base64.getEncoder().encodeToString("blob-2".toByteArray()))
        )

        verify(exactly = 2) { kmsClient.decrypt(any<DecryptRequest>()) }
    }

    @Test
    fun `KMSProvider does not cache a KMS error`() = runBlocking {
        val kmsClient = mockk<KmsClient>()
        val ciphertext = Base64.getEncoder().encodeToString("blob-1".toByteArray())
        every { kmsClient.decrypt(any<DecryptRequest>()) } throws
                KmsException.builder().message("throttled").build() andThen
                DecryptResponse.builder().plaintext(SdkBytes.fromUtf8String("sk-one")).build()
        val provider = KMSProvider(kmsClient, KotlinLogging.logger {}, "test-key", cache())

        assertFailsWith<KmsException> { provider.decrypt(ciphertext) }
        assertEquals("sk-one", provider.decrypt(ciphertext))
        assertEquals("sk-one", provider.decrypt(ciphertext))

        verify(exactly = 2) { kmsClient.decrypt(any<DecryptRequest>()) }
    }
}
