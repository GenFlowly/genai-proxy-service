package com.genflowly.models

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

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
    /** The oldest macOS it runs on (for example "14.0"), as the manifest says; null for a release from before the key. */
    val minimumMacOS: String? = null,
    /** The engine package version it is paired with (I-9 rule 16); null for a release without the engine. */
    val engine: String? = null,
    /**
     * The SHA-256 of its zip, lowercase hex, as the release workflow computed it from the built zip;
     * null for a release from before the key, or one whose value isn't 64 hex digits. The feed passes
     * it on and the app refuses an update whose zip doesn't match, or that has none.
     */
    val sha256: String? = null,
) {
    companion object {
        const val ARCH_UNIVERSAL = "universal"

        private val SHA256 = Regex("[0-9a-f]{64}")

        /** [text] as a zip's SHA-256, or null when it isn't 64 lowercase hex digits. */
        fun zipSha256(text: String?): String? = text?.trim()?.takeIf { SHA256.matches(it) }
    }
}

/**
 * An engine package the Mac app downloads before it runs (and before it installs an update that
 * needs it), as the manifest's `engines` lists it: [version] names it, [packageKey] is its zip in the
 * releases bucket, and [entry] is the whole entry as the release workflow wrote it (bytes, sha256,
 * manifestSha256, minimumMacOS, files, unpackedBytes, python, pubDate), which the feed passes on.
 */
data class DesktopEnginePackage(val version: String, val packageKey: String, val entry: JsonObject) {
    companion object {
        private val SHA256 = Regex("[0-9a-f]{64}")

        private fun JsonObject.text(key: String): String? =
            (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() }

        /** The package [element] describes, or null when the app couldn't download and check it. */
        fun parse(element: JsonElement): DesktopEnginePackage? {
            val entry = element as? JsonObject ?: return null
            val version = entry.text("version")?.takeIf { DesktopVersion.parse(it) != null } ?: return null
            val packageKey = entry.text("package") ?: return null
            if ((entry["bytes"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull?.takeIf { it > 0 } == null) return null
            if (entry.text("sha256")?.let { SHA256.matches(it) } != true || entry.text("manifestSha256")?.let { SHA256.matches(it) } != true) return null
            return DesktopEnginePackage(version, packageKey, entry)
        }
    }
}

/**
 * An embedding model package the Mac app may download for local search, as the manifest's
 * `models` lists it: [id] and [version] name it, [packageKey] is its zip in the releases bucket,
 * and [entry] is the whole entry as the release workflow wrote it (name, dims, maxTokens,
 * pooling, license, prefixes, variants, files with their sizes and sha256s, bytes, sha256,
 * pubDate), which the feed passes on to the app as it is.
 */
data class DesktopModelPackage(val id: String, val version: String, val packageKey: String, val entry: JsonObject) {

    companion object {
        /** A model id as the Mac app and the release workflow accept it. */
        private val ID = Regex("""[A-Za-z0-9][A-Za-z0-9._-]{0,80}""")

        private fun JsonObject.text(key: String): String? =
            (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() }

        private fun JsonObject.count(key: String): Int? =
            (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull?.takeIf { it > 0 }

        /**
         * The package [element] describes, or null when it isn't one the app could download: it
         * needs an id, a version, a package key, positive dims, maxTokens and bytes, and at least
         * one file.
         */
        fun parse(element: JsonElement): DesktopModelPackage? {
            val entry = element as? JsonObject ?: return null
            val id = entry.text("id")?.takeIf { ID.matches(it) } ?: return null
            val version = entry.text("version") ?: return null
            val packageKey = entry.text("package") ?: return null
            if (entry.count("dims") == null || entry.count("maxTokens") == null || entry.count("bytes") == null) return null
            if ((entry["files"] as? JsonArray).isNullOrEmpty()) return null
            return DesktopModelPackage(id, version, packageKey, entry)
        }
    }
}

/**
 * releases.json at the root of the releases bucket, which the release workflow writes: the current
 * release, the lowest version a Mac may run coding agents on (none when absent), and the embedding
 * model packages the Mac app may download (none when absent).
 */
data class DesktopReleaseManifest(
    val current: DesktopRelease,
    val minimumVersion: DesktopVersion?,
    val models: List<DesktopModelPackage> = emptyList(),
    /** The engine packages the Mac app may download (none when absent). */
    val engines: List<DesktopEnginePackage> = emptyList(),
    /**
     * The releases the update feed offers, newest first: [current], then for each kind of Mac it
     * doesn't run on the newest earlier release that does (the last universal release while the
     * current one is arm64), so an Intel Mac still updates as far as it can. A listed release above
     * the current one, as after a rollback, is never offered.
     */
    val offered: List<DesktopRelease> = listOf(current),
) {

    @Serializable
    private class File(
        val currentRelease: String,
        val minimumVersion: String? = null,
        val releases: List<Entry> = emptyList(),
        val models: JsonElement? = null,
        val engines: JsonElement? = null,
    )

    @Serializable
    private class Entry(
        val version: String,
        val pubDate: String? = null,
        val notes: String? = null,
        val zip: String? = null,
        val dmg: String? = null,
        val arch: String? = null,
        val minimumMacOS: String? = null,
        val engine: String? = null,
        val sha256: String? = null,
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
         * absent or blank, the release is universal. The release workflow checks the value. An
         * earlier release without its zip or DMG is never offered (see [offered]). A
         * `models` entry the app couldn't download (see [DesktopModelPackage.parse]) is left out
         * with a warning; `models` itself being malformed leaves them all out.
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
            val entry = requireNotNull(file.releases.firstOrNull { it.version == file.currentRelease }) { "currentRelease isn't listed" }
            val current = requireNotNull(release(entry)) { "the current release has no zip or no DMG" }
            val earlier = file.releases.mapNotNull { release(it) }.filter { it.version < currentVersion }
            return DesktopReleaseManifest(current, minimum, models(file.models), engines(file.engines), offered(current, earlier))
        }

        /** The release [entry] lists; null when it has no zip or no DMG. */
        private fun release(entry: Entry): DesktopRelease? {
            val version = DesktopVersion.parse(entry.version) ?: return null
            val zip = entry.zip?.takeIf { it.isNotBlank() } ?: return null
            val dmg = entry.dmg?.takeIf { it.isNotBlank() } ?: return null
            val arch = entry.arch?.trim()?.takeIf { it.isNotEmpty() } ?: DesktopRelease.ARCH_UNIVERSAL
            return DesktopRelease(
                version, entry.pubDate, entry.notes.orEmpty(), zip, dmg, arch,
                minimumMacOS = entry.minimumMacOS?.trim()?.takeIf { it.isNotEmpty() },
                engine = entry.engine?.trim()?.takeIf { it.isNotEmpty() },
                sha256 = DesktopRelease.zipSha256(entry.sha256),
            )
        }

        /** [current], then each [earlier] release, newest first, that runs on a kind of Mac none offered yet does. */
        private fun offered(current: DesktopRelease, earlier: List<DesktopRelease>): List<DesktopRelease> {
            val offered = mutableListOf(current)
            for (release in earlier.sortedByDescending { it.version }) {
                if (offered.none { it.arch == DesktopRelease.ARCH_UNIVERSAL || it.arch == release.arch }) offered += release
            }
            return offered
        }

        private fun engines(element: JsonElement?): List<DesktopEnginePackage> {
            val listed = element as? JsonArray ?: return emptyList()
            return listed.mapIndexedNotNull { index, entry ->
                DesktopEnginePackage.parse(entry) ?: run {
                    logger.warn { "Desktop releases: $KEY lists an engine package the app couldn't download (entry ${index + 1}); leaving it out" }
                    null
                }
            }
        }

        private fun models(element: JsonElement?): List<DesktopModelPackage> {
            if (element == null) return emptyList()
            val listed = element as? JsonArray
            if (listed == null) {
                logger.warn { "Desktop releases: $KEY has models that aren't a list; offering none" }
                return emptyList()
            }
            return listed.mapIndexedNotNull { index, entry ->
                DesktopModelPackage.parse(entry) ?: run {
                    val id = (entry as? JsonObject)?.get("id")?.let { (it as? JsonPrimitive)?.contentOrNull } ?: "entry ${index + 1}"
                    logger.warn { "Desktop releases: $KEY lists a model package the app couldn't download ($id); leaving it out" }
                    null
                }
            }
        }
    }
}
