package com.genflowly.activity.desktop

import com.genflowly.Routes
import com.genflowly.messages.DesktopMessage
import com.genflowly.messages.respondMessage
import com.genflowly.service.DesktopReleaseService
import com.genflowly.service.DesktopReleaseService.EngineDownload
import com.genflowly.service.DesktopReleaseService.ModelDownload
import com.genflowly.service.ENGINE_QUERY
import com.genflowly.service.MODEL_QUERY
import com.genflowly.service.MODEL_VERSION_QUERY
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.response.header
import io.ktor.server.response.respondRedirect
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route

/**
 * The Mac app's releases, for anyone: the update feed the app reads (which also lists the
 * embedding model packages it may download for local search), the download of the current release
 * the website links to, and the download of a model package. No sign-in is read. The answers carry
 * presigned links, so nothing may keep them (no-store) and they are never logged.
 */
fun Route.registerDesktopReleaseRoutes(releases: DesktopReleaseService) {
    get(Routes.DESKTOP_RELEASES, {
        tags("Desktop")
        summary = "The Mac app's update feed"
        description = "No sign-in. Electron's JSON update feed: currentRelease, minimumVersion (the lowest " +
            "version that may run coding agents; absent when there is none) and under releases[] the current " +
            "release, then for each kind of Mac it doesn't run on the newest earlier release that does, each " +
            "updateTo.url a link to its zip that works for an hour; releases[].arch (and updateTo.arch) says " +
            "which Macs the release runs on: arm64 (Apple silicon only) or universal; and models[], the embedding model packages the app may download (id, version, name, " +
            "dims, maxTokens, pooling, license, documentPrefix, queryPrefix, variants, files[].path/size/sha256, " +
            "bytes, sha256, pubDate) each with packageUrl, the download route's path for its package, relative " +
            "to this feed; releases[].minimumMacOS (the oldest macOS it runs on) and releases[].engine (the engine " +
            "version it is paired with) and releases[].sha256 (the zip's SHA-256, which the app checks before it installs; " +
            "absent for a release from before the key), also in updateTo; and engines[] (version, bytes, sha256, manifestSha256, " +
            "minimumMacOS, files, unpackedBytes, python, pubDate) each with packageUrl. 404 DESKTOP_RELEASES_UNAVAILABLE " +
            "when no release is published."
    }) {
        call.response.header(HttpHeaders.CacheControl, "no-store")
        val feed = releases.feed()
            ?: return@get call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_RELEASES_UNAVAILABLE)
        call.respondText(feed.toString(), ContentType.Application.Json)
    }

    get(Routes.DESKTOP_RELEASE_DOWNLOAD, {
        tags("Desktop")
        summary = "Download the Mac app, or one of its embedding model packages"
        description = "No sign-in. Redirects (302) to the current release's DMG by a link that works for 15 " +
            "minutes. With model and version, redirects (302) instead to that model package's zip (as the " +
            "feed's models[] lists it) by a link that works for an hour; 404 DESKTOP_MODEL_UNAVAILABLE when " +
            "the feed doesn't list the model at that version. With engine, redirects (302) to that engine package's " +
            "zip (as the feed's engines[] lists it) by a link that works for an hour; 404 DESKTOP_ENGINE_UNAVAILABLE " +
            "when the feed doesn't list it. 404 DESKTOP_RELEASES_UNAVAILABLE when no " +
            "release is published."
        request {
            queryParameter<String>(MODEL_QUERY) {
                description = "The id of the embedding model package to download instead of the DMG"
                required = false
            }
            queryParameter<String>(MODEL_VERSION_QUERY) {
                description = "The version of that model package, as the feed lists it"
                required = false
            }
            queryParameter<String>(ENGINE_QUERY) {
                description = "The version of the engine package to download instead of the DMG, as the feed's engines[] lists it"
                required = false
            }
        }
    }) {
        call.response.header(HttpHeaders.CacheControl, "no-store")
        call.request.queryParameters[ENGINE_QUERY]?.let { engine ->
            return@get when (val download = releases.engineDownload(engine)) {
                EngineDownload.NoReleases -> call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_RELEASES_UNAVAILABLE)
                EngineDownload.NotListed -> call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_ENGINE_UNAVAILABLE, "version" to engine)
                is EngineDownload.Link -> call.respondRedirect(download.url, permanent = false)
            }
        }
        val model = call.request.queryParameters[MODEL_QUERY]
        val version = call.request.queryParameters[MODEL_VERSION_QUERY]
        if (model != null || version != null) {
            val download = releases.modelDownload(model.orEmpty(), version.orEmpty())
            return@get when (download) {
                ModelDownload.NoReleases -> call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_RELEASES_UNAVAILABLE)
                ModelDownload.NotListed -> call.respondMessage(
                    HttpStatusCode.NotFound,
                    DesktopMessage.DESKTOP_MODEL_UNAVAILABLE,
                    "model" to model.orEmpty(),
                    "version" to version.orEmpty(),
                )
                is ModelDownload.Link -> call.respondRedirect(download.url, permanent = false)
            }
        }
        val url = releases.downloadUrl()
            ?: return@get call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_RELEASES_UNAVAILABLE)
        call.respondRedirect(url, permanent = false)
    }
}
