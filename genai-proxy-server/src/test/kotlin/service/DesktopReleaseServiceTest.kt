package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.DesktopVersion
import com.genflowly.providers.S3Provider
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The releases manifest over a mocked releases bucket: the feed and the download it gives, and
 * how the in-memory copy is loaded, refreshed and kept when a load fails.
 */
class DesktopReleaseServiceTest {

    private val store = mockk<S3Provider>()
    private val scope = AppScope()
    private var nanos = 1_000_000_000L
    private val fiveMinutes = Duration.ofMinutes(5).toNanos()
    private val service = DesktopReleaseService(store, scope, nanoTime = { nanos })

    /** What reading releases.json from the bucket gives, and how many times it was read. */
    private var bucket: suspend () -> String? = { manifest() }
    private val reads = AtomicInteger()

    init {
        coEvery { store.getText("releases.json") } coAnswers { reads.incrementAndGet(); bucket() }
        coEvery { store.presignGet(any(), any()) } answers {
            "https://releases.s3.example/${firstArg<String>()}?X-Amz-Expires=${secondArg<Duration>().seconds}"
        }
    }

    @AfterTest
    fun tearDown() = scope.shutdown()

    private fun manifest(current: String = "0.2.1", minimum: String? = "0.2.0", arch: String? = "arm64"): String =
        """{"currentRelease":"$current",${minimum?.let { "\"minimumVersion\":\"$it\"," }.orEmpty()}"releases":[
            {"version":"$current","build":"57","pubDate":"2026-12-22T10:00:00Z",${arch?.let { "\"arch\":\"$it\"," }.orEmpty()}"notes":"Updates now arrive inside the app.",
             "zip":"$current/Unbiase Code-$current.zip","dmg":"$current/Unbiase Code-$current.dmg"},
            {"version":"0.1.0","build":"40","pubDate":"2026-12-01T10:00:00Z","notes":"First.","zip":"0.1.0/a.zip","dmg":"0.1.0/a.dmg"}]}"""

    private suspend fun current(): DesktopVersion? = service.manifest(Duration.ZERO)?.current?.version

    private suspend fun awaitCurrent(version: DesktopVersion?) =
        withTimeout(5_000) { while (current() != version) delay(10) }

    /** Moves the clock on until a caller starts the next read of the bucket, and gives the read time to finish. */
    private suspend fun refresh() {
        val before = reads.get()
        withTimeout(5_000) {
            while (reads.get() == before) {
                nanos += fiveMinutes
                current()
                delay(10)
            }
        }
        delay(100)
    }

    @Test
    fun `the feed is Electron's format with the current release only, its arch on the entry and in updateTo`() = runBlocking {
        val feed = Json.parseToJsonElement(service.feed().toString())
        val expected = Json.parseToJsonElement(
            """{"currentRelease":"0.2.1","minimumVersion":"0.2.0","releases":[{"version":"0.2.1","arch":"arm64","updateTo":{
                "version":"0.2.1","name":"Unbiase Code 0.2.1","notes":"Updates now arrive inside the app.",
                "pub_date":"2026-12-22T10:00:00Z",
                "url":"https://releases.s3.example/0.2.1/Unbiase Code-0.2.1.zip?X-Amz-Expires=3600","arch":"arm64"}}]}""",
        )
        assertEquals(expected, feed)
        coVerify(exactly = 1) { store.presignGet("0.2.1/Unbiase Code-0.2.1.zip", Duration.ofHours(1)) }
    }

    @Test
    fun `a release without an arch is universal in the feed, with the Squirrel keys as they were`() = runBlocking {
        bucket = { manifest(arch = null) }
        val entry = service.feed()!!["releases"]!!.jsonArray.single().jsonObject
        assertEquals("universal", entry["arch"]!!.jsonPrimitive.content)
        assertEquals("universal", entry["updateTo"]!!.jsonObject["arch"]!!.jsonPrimitive.content)
        assertEquals(setOf("version", "arch", "updateTo"), entry.keys)
        assertEquals(setOf("version", "name", "notes", "pub_date", "url", "arch"), entry["updateTo"]!!.jsonObject.keys)
    }

    @Test
    fun `the feed leaves out minimumVersion when the manifest has none`() = runBlocking {
        bucket = { manifest(minimum = null) }
        val feed = service.feed()!!
        assertEquals(setOf("currentRelease", "releases"), feed.keys)
        assertEquals(1, feed["releases"]!!.jsonArray.size)
        assertEquals(
            setOf("version", "name", "notes", "pub_date", "url", "arch"),
            feed["releases"]!!.jsonArray[0].jsonObject["updateTo"]!!.jsonObject.keys,
        )
    }

    @Test
    fun `each feed and download makes its own link`() = runBlocking {
        service.feed()
        service.feed()
        coVerify(exactly = 2) { store.presignGet(any(), any()) }
        assertEquals(1, reads.get())
    }

    @Test
    fun `the download is a 15 minute link to the current release's DMG`() = runBlocking {
        assertEquals("https://releases.s3.example/0.2.1/Unbiase Code-0.2.1.dmg?X-Amz-Expires=900", service.downloadUrl())
    }

    @Test
    fun `without the bucket there are no releases`() = runBlocking {
        val unset = DesktopReleaseService(null, scope)
        unset.start()
        assertNull(unset.feed())
        assertNull(unset.downloadUrl())
        assertNull(unset.manifest(Duration.ofSeconds(1)))
    }

    @Test
    fun `without a manifest there are no releases`() = runBlocking {
        bucket = { null }
        assertNull(service.feed())
        assertNull(service.downloadUrl())
        coVerify(exactly = 0) { store.presignGet(any(), any()) }
    }

    @Test
    fun `a malformed manifest is no release`() = runBlocking {
        bucket = { """{"currentRelease":"0.2","releases":[]}""" }
        assertNull(service.feed())
        assertNull(service.downloadUrl())
        coVerify(exactly = 0) { store.presignGet(any(), any()) }
    }

    @Test
    fun `the copy is loaded once, then refreshed in the background once five minutes have passed`() = runBlocking {
        service.start()
        assertEquals(DesktopVersion(0, 2, 1), service.manifest(Duration.ofSeconds(5))?.current?.version)
        repeat(5) { current() }
        nanos += fiveMinutes - 1
        current()
        assertEquals(1, reads.get())

        val release = CompletableDeferred<Unit>()
        bucket = { release.await(); manifest("0.3.0") }
        nanos += 1
        assertEquals(DesktopVersion(0, 2, 1), current(), "the old copy, while the new one loads")
        repeat(5) { current() }
        release.complete(Unit)
        awaitCurrent(DesktopVersion(0, 3, 0))
        assertEquals(2, reads.get())
    }

    @Test
    fun `concurrent callers share one load`() = runBlocking {
        val release = CompletableDeferred<Unit>()
        bucket = { release.await(); manifest() }
        val answers = coroutineScope {
            val callers = List(20) { async { service.manifest(Duration.ofSeconds(5)) } }
            delay(100)
            release.complete(Unit)
            callers.awaitAll()
        }
        assertTrue(answers.all { it?.current?.version == DesktopVersion(0, 2, 1) })
        assertEquals(1, reads.get())
    }

    @Test
    fun `a refresh that fails, or finds a malformed manifest, keeps the last good copy`() = runBlocking {
        assertEquals(DesktopVersion(0, 2, 1), service.manifest(Duration.ofSeconds(5))?.current?.version)

        bucket = { throw RuntimeException("S3 is down") }
        refresh()
        assertEquals(DesktopVersion(0, 2, 1), current())
        assertTrue("0.2.1/Unbiase Code-0.2.1.zip" in service.feed().toString())

        bucket = { "{not json" }
        refresh()
        assertEquals(DesktopVersion(0, 2, 1), current())

        bucket = { manifest("0.3.0") }
        refresh()
        awaitCurrent(DesktopVersion(0, 3, 0))
    }

    @Test
    fun `a manifest taken down is no release from the next refresh`() = runBlocking {
        assertEquals(DesktopVersion(0, 2, 1), service.manifest(Duration.ofSeconds(5))?.current?.version)
        bucket = { null }
        refresh()
        awaitCurrent(null)
        assertNull(service.feed())
    }

    @Test
    fun `a first load that takes too long answers nothing in time, without waiting for it`() = runBlocking {
        val release = CompletableDeferred<Unit>()
        bucket = { release.await(); manifest() }
        val started = System.nanoTime()
        assertNull(service.manifest(Duration.ofMillis(200)))
        assertTrue(Duration.ofNanos(System.nanoTime() - started) < Duration.ofSeconds(2))
        release.complete(Unit)
        awaitCurrent(DesktopVersion(0, 2, 1))
        assertEquals(1, reads.get())
    }

    @Test
    fun `once a hung first load has been waited for, later callers don't wait for it`() = runBlocking {
        val release = CompletableDeferred<Unit>()
        bucket = { release.await(); manifest() }
        service.start()
        nanos += Duration.ofSeconds(3).toNanos()
        val started = System.nanoTime()
        assertNull(service.manifest(Duration.ofSeconds(2)))
        assertNull(service.manifest(Duration.ofSeconds(2)))
        assertTrue(Duration.ofNanos(System.nanoTime() - started) < Duration.ofSeconds(1))
        release.complete(Unit)
        awaitCurrent(DesktopVersion(0, 2, 1))
        assertEquals(1, reads.get())
    }

    @Test
    fun `after a first load that failed, callers don't wait, and the next try is five minutes later`() = runBlocking {
        bucket = { throw RuntimeException("S3 is down") }
        assertNull(service.manifest(Duration.ofSeconds(5)))
        assertNull(service.manifest(Duration.ofSeconds(5)))
        assertEquals(1, reads.get())

        bucket = { manifest() }
        nanos += fiveMinutes
        assertEquals(DesktopVersion(0, 2, 1), service.manifest(Duration.ofSeconds(5))?.current?.version)
        assertEquals(2, reads.get())
    }
}
