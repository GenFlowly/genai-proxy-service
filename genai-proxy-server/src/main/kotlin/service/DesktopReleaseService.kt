package com.genflowly.service

import com.genflowly.Routes
import com.genflowly.di.AppScope
import com.genflowly.models.DesktopEnginePackage
import com.genflowly.models.DesktopModelPackage
import com.genflowly.models.DesktopReleaseManifest
import com.genflowly.providers.S3Provider
import io.ktor.http.encodeURLParameter
import java.time.Duration
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.time.Duration.Companion.nanoseconds
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/** The Mac app's name, as the update feed shows it. */
private const val APP_NAME = "Unbiase Code"

/** How long after the first load of the manifest began the feed and the download still wait for it. */
private val FEED_WAIT: Duration = Duration.ofSeconds(10)

/** How long the links the feed and the download hand out work. */
private val ZIP_LINK_VALIDITY: Duration = Duration.ofHours(1)
private val DMG_LINK_VALIDITY: Duration = Duration.ofMinutes(15)
private val MODEL_LINK_VALIDITY: Duration = ZIP_LINK_VALIDITY

/** The query that asks the download route for a model package rather than the DMG. */
const val MODEL_QUERY = "model"
const val MODEL_VERSION_QUERY = "version"

/** The query that asks the download route for an engine package, by its version. */
const val ENGINE_QUERY = "engine"

/**
 * The Mac app's releases: releases.json ([DesktopReleaseManifest]) from the releases bucket, kept in
 * memory. A copy is answered at once however old; once [refreshInterval] has passed since the last
 * load began, the next caller starts another in the background, one at a time. A load that fails,
 * or finds a malformed manifest, keeps the last good copy. [store] is the releases bucket, null when
 * RELEASES_BUCKET isn't set: there are no releases then.
 */
class DesktopReleaseService(
    private val store: S3Provider?,
    private val appScope: AppScope,
    private val nanoTime: () -> Long = System::nanoTime,
    private val refreshInterval: Duration = Duration.ofMinutes(5),
) {
    /** What a load found: the manifest, or null when the bucket has none. */
    private class Loaded(val manifest: DesktopReleaseManifest?)

    /** A load of the manifest: when it began, and what it found (null when it failed). */
    private class Load(val startedAt: Long, val result: Deferred<Loaded?>)

    @Volatile
    private var loaded: Loaded? = null

    private val lock = Any()
    private var lastLoad: Load? = null

    /** Loads the manifest in the background, so the first caller finds it there. */
    fun start() {
        refreshIfDue()
    }

    /**
     * The manifest as last loaded. Before a load has succeeded, waits for the one under way until
     * [wait] after it began; later callers don't wait. Null when there is no bucket or no manifest,
     * or none could be loaded in time.
     */
    suspend fun manifest(wait: Duration): DesktopReleaseManifest? {
        val pending = refreshIfDue()
        loaded?.let { return it.manifest }
        val load = pending ?: return null
        val left = wait.toNanos() - (nanoTime() - load.startedAt)
        if (left <= 0) return null
        return withTimeoutOrNull(left.nanoseconds) { load.result.await() }?.manifest
    }

    /** What asking for a model package's download gives. */
    sealed interface ModelDownload {
        /** There is no release manifest at all. */
        object NoReleases : ModelDownload

        /** The manifest doesn't list this model at this version. */
        object NotListed : ModelDownload

        /** A link to the package that works for an hour. */
        class Link(val url: String) : ModelDownload
    }

    /** What asking for an engine package's download gives: the same three answers as a model's. */
    sealed interface EngineDownload {
        object NoReleases : EngineDownload
        object NotListed : EngineDownload
        class Link(val url: String) : EngineDownload
    }

    /**
     * Electron's JSON update feed (Squirrel.Mac's static format): `currentRelease`, and under
     * `releases` the manifest's [DesktopReleaseManifest.offered] releases, the current one first,
     * each with a link to its zip; and under `models` the embedding model packages the Mac app may
     * download, each as the manifest lists it with `packageUrl`, the download route's path (relative
     * to the feed) for its package; null when there is no release. Our `arch` rides along on each
     * release's entry and in its `updateTo`, keys Squirrel ignores, so the app picks the newest
     * release this Mac can run before it downloads anything; `minimumMacOS`, `engine` and `sha256` (the
     * zip's digest, which the app checks before it installs) ride along the same way, and `engines`
     * lists the engine packages like `models`. Squirrel, and apps from before 2026-12-23, read only the
     * entry of `currentRelease`.
     */
    suspend fun feed(): JsonObject? {
        val store = store ?: return null
        val manifest = manifest(FEED_WAIT) ?: return null
        val offered = manifest.offered.map { it to store.presignGet(it.zipKey, ZIP_LINK_VALIDITY) }
        return buildJsonObject {
            put("currentRelease", manifest.current.version.toString())
            manifest.minimumVersion?.let { put("minimumVersion", it.toString()) }
            putJsonArray("releases") {
                offered.forEach { (release, url) ->
                    addJsonObject {
                        put("version", release.version.toString())
                        put("arch", release.arch)
                        release.minimumMacOS?.let { put("minimumMacOS", it) }
                        release.engine?.let { put("engine", it) }
                        release.sha256?.let { put("sha256", it) }
                        putJsonObject("updateTo") {
                            put("version", release.version.toString())
                            put("name", "$APP_NAME ${release.version}")
                            put("notes", release.notes)
                            release.pubDate?.let { put("pub_date", it) }
                            put("url", url)
                            put("arch", release.arch)
                            release.minimumMacOS?.let { put("minimumMacOS", it) }
                            release.engine?.let { put("engine", it) }
                            release.sha256?.let { put("sha256", it) }
                        }
                    }
                }
            }
            putJsonArray("models") {
                manifest.models.forEach { model ->
                    add(JsonObject(model.entry - "package" + ("packageUrl" to JsonPrimitive(packagePath(model)))))
                }
            }
            putJsonArray("engines") {
                manifest.engines.forEach { engine ->
                    add(JsonObject(engine.entry - "package" + ("packageUrl" to JsonPrimitive(packagePath(engine)))))
                }
            }
        }
    }

    /** The download route's path for [model]'s package, relative to the feed. */
    private fun packagePath(model: DesktopModelPackage): String =
        "${Routes.DESKTOP_RELEASE_DOWNLOAD}?$MODEL_QUERY=${model.id.encodeURLParameter()}&$MODEL_VERSION_QUERY=${model.version.encodeURLParameter()}"

    /** The download route's path for [engine]'s package, relative to the feed. */
    private fun packagePath(engine: DesktopEnginePackage): String =
        "${Routes.DESKTOP_RELEASE_DOWNLOAD}?$ENGINE_QUERY=${engine.version.encodeURLParameter()}"

    /** A link to the current release's DMG; null when there is no release. */
    suspend fun downloadUrl(): String? {
        val store = store ?: return null
        val manifest = manifest(FEED_WAIT) ?: return null
        return store.presignGet(manifest.current.dmgKey, DMG_LINK_VALIDITY)
    }

    /** A link to the package of model [id] at [version]; see [ModelDownload]. */
    suspend fun modelDownload(id: String, version: String): ModelDownload {
        val store = store ?: return ModelDownload.NoReleases
        val manifest = manifest(FEED_WAIT) ?: return ModelDownload.NoReleases
        val model = manifest.models.firstOrNull { it.id == id && it.version == version } ?: return ModelDownload.NotListed
        return ModelDownload.Link(store.presignGet(model.packageKey, MODEL_LINK_VALIDITY))
    }

    /** A link to the engine package of [version]; see [EngineDownload]. */
    suspend fun engineDownload(version: String): EngineDownload {
        val store = store ?: return EngineDownload.NoReleases
        val manifest = manifest(FEED_WAIT) ?: return EngineDownload.NoReleases
        val engine = manifest.engines.firstOrNull { it.version == version } ?: return EngineDownload.NotListed
        return EngineDownload.Link(store.presignGet(engine.packageKey, MODEL_LINK_VALIDITY))
    }

    /** The load under way: one starts when none is and the last began [refreshInterval] ago or more. */
    private fun refreshIfDue(): Load? {
        val store = store ?: return null
        synchronized(lock) {
            val last = lastLoad
            if (last != null && last.result.isActive) return last
            val now = nanoTime()
            if (last != null && now - last.startedAt < refreshInterval.toNanos()) return null
            return Load(now, appScope.async { fetch(store) }).also { lastLoad = it }
        }
    }

    private suspend fun fetch(store: S3Provider): Loaded? {
        val text = try {
            store.getText(DesktopReleaseManifest.KEY)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn { "Desktop releases: reading ${DesktopReleaseManifest.KEY} failed (${e.javaClass.simpleName}: ${e.message}); keeping the last copy" }
            return null
        }
        val manifest = try {
            text?.let { DesktopReleaseManifest.parse(it) }
        } catch (e: IllegalArgumentException) {
            logger.warn { "Desktop releases: ${DesktopReleaseManifest.KEY} is malformed (${e.message}); keeping the last copy" }
            return null
        }
        return Loaded(manifest).also { loaded = it }
    }
}
