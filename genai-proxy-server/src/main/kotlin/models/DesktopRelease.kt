package com.genflowly.models

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** A Mac app version: plain major.minor.patch, compared part by part as numbers (0.10.0 is above 0.9.0). */
data class DesktopVersion(val major: Int, val minor: Int, val patch: Int) : Comparable<DesktopVersion> {
    override fun compareTo(other: DesktopVersion): Int =
        compareValuesBy(this, other, { it.major }, { it.minor }, { it.patch })

    override fun toString(): String = "$major.$minor.$patch"

    companion object {
        private val PATTERN = Regex("""(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})""")

        /** The version [text] names, or null when it isn't a plain major.minor.patch. */
        fun parse(text: String?): DesktopVersion? {
            val match = PATTERN.matchEntire(text ?: return null) ?: return null
            val (major, minor, patch) = match.destructured
            return DesktopVersion(major.toInt(), minor.toInt(), patch.toInt())
        }
    }
}

/** The current Mac app release: what the update feed and the download need of it. */
data class DesktopRelease(
    val version: DesktopVersion,
    /** When it was published, as the manifest has it; null when it doesn't say. */
    val pubDate: String?,
    val notes: String,
    /** The keys of its zip (for updates) and its DMG (for downloads) in the releases bucket. */
    val zipKey: String,
    val dmgKey: String,
    /**
     * The Macs it runs on, as the manifest says: "arm64" (Apple silicon only, every release since
     * 2026-12-23) or [ARCH_UNIVERSAL] (Apple silicon and Intel), which a release without the key is.
     * The feed passes it on; an Intel Mac's app declines a release it can't run.
     */
    val arch: String = ARCH_UNIVERSAL,
) {
    companion object {
        const val ARCH_UNIVERSAL = "universal"
    }
}

/**
 * releases.json at the root of the releases bucket, which the release workflow writes: the current
 * release, and the lowest version a Mac may run coding agents on (none when absent).
 */
data class DesktopReleaseManifest(val current: DesktopRelease, val minimumVersion: DesktopVersion?) {

    @Serializable
    private class File(
        val currentRelease: String,
        val minimumVersion: String? = null,
        val releases: List<Entry> = emptyList(),
    )

    @Serializable
    private class Entry(
        val version: String,
        val pubDate: String? = null,
        val notes: String? = null,
        val zip: String? = null,
        val dmg: String? = null,
        val arch: String? = null,
    )

    companion object {
        /** Its key in the releases bucket. */
        const val KEY = "releases.json"

        private val json = Json { ignoreUnknownKeys = true }

        /**
         * The manifest in [text]. Keys it doesn't know are ignored; it is malformed
         * (IllegalArgumentException, saying why) when it isn't JSON of this shape, a version isn't
         * major.minor.patch, the current release isn't listed with its zip and DMG, or the minimum
         * is above the current release. A release's `arch` is passed on as written (trimmed);
         * absent or blank, the release is universal. The release workflow checks the value.
         */
        fun parse(text: String): DesktopReleaseManifest {
            val file = try {
                json.decodeFromString<File>(text)
            } catch (e: Exception) {
                throw IllegalArgumentException("not a release manifest")
            }
            val currentVersion = requireNotNull(DesktopVersion.parse(file.currentRelease)) { "currentRelease isn't major.minor.patch" }
            file.releases.forEach { requireNotNull(DesktopVersion.parse(it.version)) { "a release's version isn't major.minor.patch" } }
            val minimum = file.minimumVersion?.takeIf { it.isNotBlank() }?.let {
                requireNotNull(DesktopVersion.parse(it)) { "minimumVersion isn't major.minor.patch" }
            }
            require(minimum == null || minimum <= currentVersion) { "minimumVersion is above currentRelease" }
            val current = requireNotNull(file.releases.firstOrNull { it.version == file.currentRelease }) { "currentRelease isn't listed" }
            val zip = current.zip?.takeIf { it.isNotBlank() }
            val dmg = current.dmg?.takeIf { it.isNotBlank() }
            require(zip != null && dmg != null) { "the current release has no zip or no DMG" }
            val arch = current.arch?.trim()?.takeIf { it.isNotEmpty() } ?: DesktopRelease.ARCH_UNIVERSAL
            return DesktopReleaseManifest(
                DesktopRelease(currentVersion, current.pubDate, current.notes.orEmpty(), zip, dmg, arch),
                minimum,
            )
        }
    }
}
