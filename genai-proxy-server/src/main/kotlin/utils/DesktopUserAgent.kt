package com.genflowly.utils

import com.genflowly.models.DesktopVersion
import mu.KotlinLogging
import java.util.concurrent.atomic.AtomicBoolean

private val logger = KotlinLogging.logger {}

private const val MARKER_PRODUCT = "GenflowlyDesktop/"
private val MARKER = Regex("""GenflowlyDesktop/\S+ runner/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:\s|$)""")
private val VERSION = Regex("""(?:^|\s)GenflowlyDesktop/(\S+)""")
internal val warnedMalformed = AtomicBoolean(false)

/**
 * The runner id the Mac app appends to its user agent ("GenflowlyDesktop/<version> runner/<id>"),
 * lowercased, or null for any other client. A run started with it runs its Coding agent steps
 * on that Mac. A marker that doesn't parse is logged once per process, then ignored.
 */
fun desktopRunnerId(userAgent: String?, warn: (String) -> Unit = { logger.warn { it } }): String? {
    if (userAgent == null || !userAgent.contains(MARKER_PRODUCT)) return null
    val match = MARKER.find(userAgent)
    if (match == null) {
        if (warnedMalformed.compareAndSet(false, true)) {
            warn("Ignoring a malformed Mac app marker in a user agent: $userAgent")
        }
        return null
    }
    return match.groupValues[1].lowercase()
}

/**
 * The Mac app's version from its user agent marker ("GenflowlyDesktop/<version> …"), or null for
 * any other client and for a version that isn't plain major.minor.patch.
 */
fun desktopAppVersion(userAgent: String?): DesktopVersion? {
    if (userAgent == null || !userAgent.contains(MARKER_PRODUCT)) return null
    return DesktopVersion.parse(VERSION.find(userAgent)?.groupValues?.get(1))
}

/** True when the id has the runner id's shape (a UUID), as the Mac app makes them. */
fun isRunnerId(value: String?): Boolean =
    value != null && Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").matches(value)
