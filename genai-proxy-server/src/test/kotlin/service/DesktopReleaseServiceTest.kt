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

    private fun manifest(
        current: String = "0.2.1",
        minimum: String? = "0.2.0",
        arch: String? = "arm64",
        models: String? = null,
        engines: String? = null,
        paired: String = "",
    ): String =
        """{"currentRelease":"$current",${minimum?.let { "\"minimumVersion\":\"$it\"," }.orEmpty()}"releases":[
            {"version":"$current","build":"57","pubDate":"2026-12-22T10:00:00Z",${arch?.let { "\"arch\":\"$it\"," }.orEmpty()}$paired"notes":"Updates now arrive inside the app.",
             "zip":"$current/Unbiase Code-$current.zip","dmg":"$current/Unbiase Code-$current.dmg"},
            {"version":"0.1.0","build":"40","pubDate":"2026-12-01T10:00:00Z","notes":"First.","zip":"0.1.0/a.zip","dmg":"0.1.0/a.dmg"}]
            ${models?.let { ",\"models\":$it" }.orEmpty()}${engines?.let { ",\"engines\":$it" }.orEmpty()}}"""

    private fun engine(version: String = "1.0.0"): String = """{
        "version":"$version","python":"3.11.18","minimumMacOS":"14.0","files":22645,"unpackedBytes":518000000,
        "bytes":175000000,"sha256":"$sha","manifestSha256":"$sha","signed":true,
        "package":"engines/$version/engine.zip","pubDate":"2026-12-24T12:00:00Z"}"""

    private val sha = "b".repeat(64)

    private fun model(id: String = "bge-small-en-v1.5", version: String = "1"): String = """{
        "id":"$id","version":"$version","name":"BGE small (English)","dims":384,"maxTokens":512,"pooling":"cls","license":"MIT",
        "documentPrefix":"","queryPrefix":"query: ","variants":{"int8":"onnx/model_quantized.onnx"},
        "files":[{"path":"onnx/model_quantized.onnx","size":34000000,"sha256":"$sha"}],
        "bytes":30000000,"sha256":"$sha","package":"models/$id/$version/package.zip","pubDate":"2026-12-22T12:00:00Z"}"""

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
    fun `the feed is Electron's format with the current release, then the newest earlier one for the Macs it doesn't run on, each arch on the entry and in updateTo`() = runBlocking {
        val feed = Json.parseToJsonElement(service.feed().toString())
        val expected = Json.parseToJsonElement(
            """{"currentRelease":"0.2.1","minimumVersion":"0.2.0","releases":[{"version":"0.2.1","arch":"arm64","updateTo":{
                "version":"0.2.1","name":"Unbiase Code 0.2.1","notes":"Updates now arrive inside the app.",
                "pub_date":"2026-12-22T10:00:00Z",
                "url":"https://releases.s3.example/0.2.1/Unbiase Code-0.2.1.zip?X-Amz-Expires=3600","arch":"arm64"}},
                {"version":"0.1.0","arch":"universal","updateTo":{
                "version":"0.1.0","name":"Unbiase Code 0.1.0","notes":"First.","pub_date":"2026-12-01T10:00:00Z",
                "url":"https://releases.s3.example/0.1.0/a.zip?X-Amz-Expires=3600","arch":"universal"}}],"models":[],"engines":[]}""",
        )
        assertEquals(expected, feed)
        coVerify(exactly = 1) { store.presignGet("0.2.1/Unbiase Code-0.2.1.zip", Duration.ofHours(1)) }
        coVerify(exactly = 1) { store.presignGet("0.1.0/a.zip", Duration.ofHours(1)) }
        coVerify(exactly = 2) { store.presignGet(any(), any()) }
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
    fun `the feed carries each model package as listed, its package key replaced by the download route's path`() = runBlocking {
        bucket = { manifest(models = "[${model()},${model("e5.small_v2", "2026.1")}]") }
        val models = service.feed()!!["models"]!!.jsonArray
        val expected = Json.parseToJsonElement(
            """{"id":"bge-small-en-v1.5","version":"1","name":"BGE small (English)","dims":384,"maxTokens":512,"pooling":"cls",
                "license":"MIT","documentPrefix":"","queryPrefix":"query: ","variants":{"int8":"onnx/model_quantized.onnx"},
                "files":[{"path":"onnx/model_quantized.onnx","size":34000000,"sha256":"$sha"}],
                "bytes":30000000,"sha256":"$sha","pubDate":"2026-12-22T12:00:00Z",
                "packageUrl":"/api/v1/desktop/releases/download?model=bge-small-en-v1.5&version=1"}""",
        )
        assertEquals(expected, models[0])
        assertEquals(
            "/api/v1/desktop/releases/download?model=e5.small_v2&version=2026.1",
            models[1].jsonObject["packageUrl"]!!.jsonPrimitive.content,
        )
        coVerify(exactly = 0) { store.presignGet(match { it.startsWith("models/") }, any()) }
    }

    @Test
    fun `a model package download is an hour's link to its zip, and an unknown model or version is not listed`() = runBlocking {
        bucket = { manifest(models = "[${model()}]") }
        val link = service.modelDownload("bge-small-en-v1.5", "1")
        assertTrue(link is DesktopReleaseService.ModelDownload.Link)
        assertEquals("https://releases.s3.example/models/bge-small-en-v1.5/1/package.zip?X-Amz-Expires=3600", (link as DesktopReleaseService.ModelDownload.Link).url)
        assertEquals(DesktopReleaseService.ModelDownload.NotListed, service.modelDownload("bge-small-en-v1.5", "2"))
        assertEquals(DesktopReleaseService.ModelDownload.NotListed, service.modelDownload("e5-small-v2", "1"))
        assertEquals(DesktopReleaseService.ModelDownload.NotListed, service.modelDownload("", ""))
        coVerify(exactly = 1) { store.presignGet(any(), any()) }
    }

    @Test
    fun `without releases a model package download says so`() = runBlocking {
        bucket = { null }
        assertEquals(DesktopReleaseService.ModelDownload.NoReleases, service.modelDownload("bge-small-en-v1.5", "1"))
        val unset = DesktopReleaseService(null, scope)
        assertEquals(DesktopReleaseService.ModelDownload.NoReleases, unset.modelDownload("bge-small-en-v1.5", "1"))
    }

    @Test
    fun `a release's zip sha256 rides on its entry and in updateTo as the manifest has it, and a release without one has no key`() = runBlocking {
        val digest = "c".repeat(64)
        bucket = { manifest(paired = "\"sha256\":\"$digest\",") }
        val releases = service.feed()!!["releases"]!!.jsonArray
        val current = releases[0].jsonObject
        assertEquals(digest, current["sha256"]!!.jsonPrimitive.content)
        assertEquals(digest, current["updateTo"]!!.jsonObject["sha256"]!!.jsonPrimitive.content)
        val older = releases.last().jsonObject
        assertEquals("0.1.0", older["version"]!!.jsonPrimitive.content)
        assertNull(older["sha256"])
        assertNull(older["updateTo"]!!.jsonObject["sha256"])
    }

    @Test
    fun `a release's minimumMacOS and paired engine ride on its entry and in updateTo, and the engines are listed with their download path`() = runBlocking {
        bucket = { manifest(engines = "[${engine()}]", paired = "\"minimumMacOS\":\"14.0\",\"engine\":\"1.0.0\",") }
        val feed = service.feed()!!
        val entry = feed["releases"]!!.jsonArray[0].jsonObject
        assertEquals("14.0", entry["minimumMacOS"]!!.jsonPrimitive.content)
        assertEquals("1.0.0", entry["engine"]!!.jsonPrimitive.content)
        assertEquals("14.0", entry["updateTo"]!!.jsonObject["minimumMacOS"]!!.jsonPrimitive.content)
        assertEquals("1.0.0", entry["updateTo"]!!.jsonObject["engine"]!!.jsonPrimitive.content)
        val listed = feed["engines"]!!.jsonArray.single().jsonObject
        assertEquals("/api/v1/desktop/releases/download?engine=1.0.0", listed["packageUrl"]!!.jsonPrimitive.content)
        assertEquals(sha, listed["manifestSha256"]!!.jsonPrimitive.content)
        assertEquals(null, listed["package"])
        coVerify(exactly = 0) { store.presignGet(match { it.startsWith("engines/") }, any()) }
    }

    @Test
    fun `an engine package download is an hour's link to its zip, and a version not listed is not`() = runBlocking {
        bucket = { manifest(engines = "[${engine()},{\"version\":\"2.0.0\",\"package\":\"engines/2.0.0/engine.zip\"}]") }
        val link = service.engineDownload("1.0.0")
        assertEquals("https://releases.s3.example/engines/1.0.0/engine.zip?X-Amz-Expires=3600", (link as DesktopReleaseService.EngineDownload.Link).url)
        assertEquals(DesktopReleaseService.EngineDownload.NotListed, service.engineDownload("2.0.0"))
        assertEquals(DesktopReleaseService.EngineDownload.NotListed, service.engineDownload("9.9.9"))
        assertEquals(DesktopReleaseService.EngineDownload.NoReleases, DesktopReleaseService(null, scope).engineDownload("1.0.0"))
    }

    @Test
    fun `the feed leaves out minimumVersion when the manifest has none`() = runBlocking {
        bucket = { manifest(minimum = null) }
        val feed = service.feed()!!
        assertEquals(setOf("currentRelease", "releases", "models", "engines"), feed.keys)
        assertEquals(0, feed["models"]!!.jsonArray.size)
        assertEquals(2, feed["releases"]!!.jsonArray.size)
        feed["releases"]!!.jsonArray.forEach {
            assertEquals(setOf("version", "name", "notes", "pub_date", "url", "arch"), it.jsonObject["updateTo"]!!.jsonObject.keys)
        }
    }

    @Test
    fun `each feed and download makes its own link`() = runBlocking {
        service.feed()
        service.feed()
        coVerify(exactly = 4) { store.presignGet(any(), any()) }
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
