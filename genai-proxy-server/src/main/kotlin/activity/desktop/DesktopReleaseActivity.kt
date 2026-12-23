package com.genflowly.activity.desktop

import com.genflowly.Routes
import com.genflowly.messages.DesktopMessage
import com.genflowly.messages.respondMessage
import com.genflowly.service.DesktopReleaseService
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.response.header
import io.ktor.server.response.respondRedirect
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route

/**
 * The Mac app's releases, for anyone: the update feed the app reads, and the download of the
 * current release the website links to. No sign-in is read. The answers carry presigned links,
 * so nothing may keep them (no-store) and they are never logged.
 */
fun Route.registerDesktopReleaseRoutes(releases: DesktopReleaseService) {
    get(Routes.DESKTOP_RELEASES, {
        tags("Desktop")
        summary = "The Mac app's update feed"
        description = "No sign-in. Electron's JSON update feed: currentRelease, minimumVersion (the lowest " +
            "version that may run coding agents; absent when there is none) and the current release under " +
            "releases[].updateTo, whose url is a link to its zip that works for an hour. releases[].arch " +
            "(and updateTo.arch) says which Macs the release runs on: arm64 (Apple silicon only) or " +
            "universal. 404 DESKTOP_RELEASES_UNAVAILABLE when no release is published."
    }) {
        call.response.header(HttpHeaders.CacheControl, "no-store")
        val feed = releases.feed()
            ?: return@get call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_RELEASES_UNAVAILABLE)
        call.respondText(feed.toString(), ContentType.Application.Json)
    }

    get(Routes.DESKTOP_RELEASE_DOWNLOAD, {
        tags("Desktop")
        summary = "Download the Mac app"
        description = "No sign-in. Redirects (302) to the current release's DMG by a link that works for 15 " +
            "minutes. 404 DESKTOP_RELEASES_UNAVAILABLE when no release is published."
    }) {
        call.response.header(HttpHeaders.CacheControl, "no-store")
        val url = releases.downloadUrl()
            ?: return@get call.respondMessage(HttpStatusCode.NotFound, DesktopMessage.DESKTOP_RELEASES_UNAVAILABLE)
        call.respondRedirect(url, permanent = false)
    }
}
