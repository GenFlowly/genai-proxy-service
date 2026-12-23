package com.genflowly.models

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** releases.json as the release workflow writes it, and the versions in it. */
class DesktopReleaseManifestTest {

    private fun manifest(
        currentRelease: String = "\"0.2.1\"",
        minimumVersion: String? = "\"0.2.0\"",
        releases: String = """[
            {"version":"0.2.1","build":"57","pubDate":"2026-12-22T10:00:00Z","arch":"arm64","notes":"Updates now arrive inside the app.",
             "zip":"0.2.1/Unbiase Code-0.2.1.zip","dmg":"0.2.1/Unbiase Code-0.2.1.dmg"},
            {"version":"0.2.0","build":"51","pubDate":"2026-12-15T10:00:00Z","notes":"","zip":"0.2.0/a.zip","dmg":"0.2.0/a.dmg"}
        ]""",
    ): String = """{"currentRelease":$currentRelease,${minimumVersion?.let { "\"minimumVersion\":$it," }.orEmpty()}"releases":$releases}"""

    @Test
    fun `the contract's manifest gives the current release and the minimum`() {
        val parsed = DesktopReleaseManifest.parse(manifest())
        assertEquals(DesktopVersion(0, 2, 1), parsed.current.version)
        assertEquals("2026-12-22T10:00:00Z", parsed.current.pubDate)
        assertEquals("Updates now arrive inside the app.", parsed.current.notes)
        assertEquals("0.2.1/Unbiase Code-0.2.1.zip", parsed.current.zipKey)
        assertEquals("0.2.1/Unbiase Code-0.2.1.dmg", parsed.current.dmgKey)
        assertEquals("arm64", parsed.current.arch)
        assertEquals(DesktopVersion(0, 2, 0), parsed.minimumVersion)
    }

    @Test
    fun `a release without an arch, from before the key, is universal, and so is a blank one`() {
        val universal = """[{"version":"0.2.1","zip":"z","dmg":"d"}]"""
        assertEquals("universal", DesktopReleaseManifest.parse(manifest(releases = universal)).current.arch)
        val blank = """[{"version":"0.2.1","zip":"z","dmg":"d","arch":"  "}]"""
        assertEquals("universal", DesktopReleaseManifest.parse(manifest(releases = blank)).current.arch)
        val nulled = """[{"version":"0.2.1","zip":"z","dmg":"d","arch":null}]"""
        assertEquals("universal", DesktopReleaseManifest.parse(manifest(releases = nulled)).current.arch)
    }

    @Test
    fun `the arch is passed on as written, trimmed, the release workflow having checked it`() {
        val spaced = """[{"version":"0.2.1","zip":"z","dmg":"d","arch":" arm64 "}]"""
        assertEquals("arm64", DesktopReleaseManifest.parse(manifest(releases = spaced)).current.arch)
        val explicit = """[{"version":"0.2.1","zip":"z","dmg":"d","arch":"universal"}]"""
        assertEquals("universal", DesktopReleaseManifest.parse(manifest(releases = explicit)).current.arch)
    }

    @Test
    fun `keys it doesn't know are ignored`() {
        val parsed = DesktopReleaseManifest.parse(
            """{"currentRelease":"1.0.0","channel":"stable","releases":[{"version":"1.0.0","zip":"z","dmg":"d","sha256":"ab","size":12}]}""",
        )
        assertEquals(DesktopVersion(1, 0, 0), parsed.current.version)
        assertEquals("", parsed.current.notes)
        assertNull(parsed.current.pubDate)
        assertEquals("universal", parsed.current.arch)
    }

    @Test
    fun `an absent, null or blank minimum is no minimum`() {
        assertNull(DesktopReleaseManifest.parse(manifest(minimumVersion = null)).minimumVersion)
        assertNull(DesktopReleaseManifest.parse(manifest(minimumVersion = "null")).minimumVersion)
        assertNull(DesktopReleaseManifest.parse(manifest(minimumVersion = "\"\"")).minimumVersion)
    }

    @Test
    fun `a malformed manifest is refused, saying why`() {
        val malformed = mapOf(
            "not JSON" to "releases",
            "not the shape" to """{"releases":[]}""",
            "current not a version" to manifest(currentRelease = "\"0.2\""),
            "current a number" to manifest(currentRelease = "1"),
            "minimum not a version" to manifest(minimumVersion = "\"latest\""),
            "minimum above current" to manifest(minimumVersion = "\"0.3.0\""),
            "a release's version malformed" to manifest(releases = """[{"version":"0.2.1","zip":"z","dmg":"d"},{"version":"v0.1.0"}]"""),
            "current not listed" to manifest(releases = """[{"version":"0.2.0","zip":"z","dmg":"d"}]"""),
            "current without a zip" to manifest(releases = """[{"version":"0.2.1","dmg":"d"}]"""),
            "current with a blank DMG" to manifest(releases = """[{"version":"0.2.1","zip":"z","dmg":" "}]"""),
        )
        malformed.forEach { (case, text) ->
            val refused = assertFailsWith<IllegalArgumentException>(case) { DesktopReleaseManifest.parse(text) }
            assertTrue(!refused.message.isNullOrBlank(), case)
        }
    }

    @Test
    fun `versions compare part by part as numbers`() {
        val v = { text: String -> DesktopVersion.parse(text)!! }
        assertTrue(v("0.10.0") > v("0.9.0"))
        assertTrue(v("0.2.10") > v("0.2.9"))
        assertTrue(v("1.0.0") > v("0.99.99"))
        assertTrue(v("0.2.0") < v("0.2.1"))
        assertEquals(0, v("0.2.1").compareTo(v("0.2.1")))
        assertEquals("12.0.345", v("12.0.345").toString())
    }

    @Test
    fun `only a plain major dot minor dot patch is a version`() {
        listOf(null, "", "1.2", "1.2.3.4", "v1.2.3", "1.2.3-beta.1", "1.2.x", "01.2.3", " 1.2.3", "1.2.3 ", "1234567890.0.0")
            .forEach { assertNull(DesktopVersion.parse(it), "$it") }
    }
}
