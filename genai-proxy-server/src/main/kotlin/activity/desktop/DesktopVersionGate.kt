package com.genflowly.activity.desktop

import com.genflowly.messages.DesktopMessage
import com.genflowly.messages.respondMessage
import com.genflowly.service.DesktopReleaseService
import com.genflowly.utils.desktopAppVersion
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.createRouteScopedPlugin
import io.ktor.server.auth.authenticate
import io.ktor.server.request.userAgent
import io.ktor.server.routing.Route
import java.time.Duration

/** How long after the first load of the release manifest began runner calls wait for it; later ones go on unchecked. */
private val MANIFEST_WAIT: Duration = Duration.ofSeconds(2)

/** Installs a [DesktopVersionGate] on a route: [releases] must be set. */
class DesktopVersionGateConfig {
    var releases: DesktopReleaseService? = null
}

/**
 * Refuses a Mac app below the release manifest's minimumVersion: 426 DESKTOP_UPDATE_REQUIRED, with
 * the minimum and the current release. It runs before anything else, the sign-in included, so an
 * outdated app hears it whatever its token, and nothing of the call is read or passed on. The
 * version comes from the app's user agent marker; a caller without one (another client, or a Mac
 * app from before the marker carried it) or with a version that isn't major.minor.patch passes, as
 * does every call while there is no manifest or no minimum, or while none could be loaded. The
 * manifest is the in-memory copy: a call waits only while its first load is under way, and only
 * until [MANIFEST_WAIT] after that load began.
 */
val DesktopVersionGate = createRouteScopedPlugin("DesktopVersionGate", ::DesktopVersionGateConfig) {
    val releases = requireNotNull(pluginConfig.releases) { "DesktopVersionGate installed without releases" }
    onCall { call ->
        val version = desktopAppVersion(call.request.userAgent()) ?: return@onCall
        val manifest = releases.manifest(MANIFEST_WAIT) ?: return@onCall
        val minimum = manifest.minimumVersion ?: return@onCall
        if (version >= minimum) return@onCall
        call.respondMessage(
            HttpStatusCode.UpgradeRequired, DesktopMessage.DESKTOP_UPDATE_REQUIRED,
            "minimumVersion" to minimum, "currentRelease" to manifest.current.version,
        )
    }
}

/**
 * The only way to declare a route of the Mac app's (/api/v1/desktop/runners, /devices, /sync):
 * [DesktopVersionGate] (when [releases] is given), then the sign-in, an Auth0 JWT only. A
 * developer API key is never accepted here: these routes hand out the account's vendor keys
 * (sealed to a device), its Build data and coding jobs that run on the user's Mac.
 */
fun Route.desktopRunnerRoutes(releases: DesktopReleaseService?, build: Route.() -> Unit) {
    authenticate("auth0") {
        releases?.let { install(DesktopVersionGate) { this.releases = it } }
        build()
    }
}
