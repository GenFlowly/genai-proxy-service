package com.genflowly.models

import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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
        models: String? = null,
    ): String = """{"currentRelease":$currentRelease,${minimumVersion?.let { "\"minimumVersion\":$it," }.orEmpty()}"releases":$releases${models?.let { ",\"models\":$it" }.orEmpty()}}"""

    private val sha = "a".repeat(64)

    /** A model entry as scripts/manifest.js addModel writes it. */
    private fun model(id: String = "bge-small-en-v1.5", version: String = "1", extra: String = ""): String = """{
        "id":"$id","version":"$version","name":"BGE small (English)","dims":384,"maxTokens":512,"pooling":"cls",
        "license":"MIT","documentPrefix":"","queryPrefix":"Represent this sentence for searching relevant passages: ",
        "variants":{"int8":"onnx/model_quantized.onnx"},
        "files":[{"path":"onnx/model_quantized.onnx","size":34000000,"sha256":"$sha"},{"path":"tokenizer.json","size":711000,"sha256":"$sha"}],
        "bytes":30000000,"sha256":"$sha","package":"models/$id/$version/package.zip","pubDate":"2026-12-22T12:00:00Z"$extra}"""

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
    fun `a release's zip sha256 is kept as written, and a missing or malformed one is none`() {
        val digest = "0123456789abcdef".repeat(4)
        val listed = """[{"version":"0.2.1","zip":"z","dmg":"d","sha256":"$digest"}]"""
        assertEquals(digest, DesktopReleaseManifest.parse(manifest(releases = listed)).current.sha256)
        assertNull(DesktopReleaseManifest.parse(manifest(releases = """[{"version":"0.2.1","zip":"z","dmg":"d"}]""")).current.sha256)
        for (bad in listOf("", "abc", digest.uppercase(), "g".repeat(64), digest + "0")) {
            val malformed = """[{"version":"0.2.1","zip":"z","dmg":"d","sha256":"$bad"}]"""
            assertNull(DesktopReleaseManifest.parse(manifest(releases = malformed)).current.sha256, bad)
        }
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

    /** A release entry as scripts/manifest.js addRelease writes it, with no arch when [arch] is null. */
    private fun entry(version: String, arch: String? = "arm64", zip: String = "\"$version/a.zip\"") =
        """{"version":"$version",${arch?.let { "\"arch\":\"$it\"," }.orEmpty()}"zip":$zip,"dmg":"$version/a.dmg"}"""

    private fun offered(vararg entries: String, current: String = "0.4.1") =
        DesktopReleaseManifest.parse(manifest("\"$current\"", null, "[${entries.joinToString(",")}]")).offered.map { "${it.version} ${it.arch}" }

    @Test
    fun `an arm64 current release is offered with the newest universal one before it, for Intel Macs`() {
        val releases = arrayOf(
            entry("0.4.1"), entry("0.4.0"), entry("0.2.12"), entry("0.2.11", arch = null), entry("0.2.10", arch = "universal"), entry("0.2.9", arch = null),
        )
        assertEquals(listOf("0.4.1 arm64", "0.2.11 universal"), offered(*releases))
        val parsed = DesktopReleaseManifest.parse(manifest("\"0.4.1\"", null, "[${releases.joinToString(",")}]"))
        assertEquals("0.2.11/a.zip", parsed.offered[1].zipKey)
        assertEquals(parsed.current, parsed.offered[0])
    }

    @Test
    fun `a universal current release runs on every Mac, so it is the only one offered`() {
        assertEquals(listOf("0.4.1 universal"), offered(entry("0.4.1", arch = "universal"), entry("0.4.0"), entry("0.2.11", arch = null)))
        assertEquals(listOf("0.4.1 arm64"), offered(entry("0.4.1"), entry("0.4.0")))
    }

    @Test
    fun `a release above the current one, as after a rollback, or one without its zip, is never offered`() {
        assertEquals(listOf("0.4.0 arm64", "0.2.10 universal"), offered(
            entry("0.5.0", arch = "universal"), entry("0.4.1"), entry("0.4.0"), entry("0.2.11", arch = null, zip = "\" \""), entry("0.2.10", arch = null),
            current = "0.4.0",
        ))
        assertEquals(listOf("0.4.0 arm64"), offered(entry("0.4.0"), """{"version":"0.2.11","zip":"z"}""", current = "0.4.0"))
    }

    @Test
    fun `without models there are none`() {
        assertEquals(emptyList(), DesktopReleaseManifest.parse(manifest()).models)
        assertEquals(emptyList(), DesktopReleaseManifest.parse(manifest(models = "null")).models)
        assertEquals(emptyList(), DesktopReleaseManifest.parse(manifest(models = "[]")).models)
    }

    @Test
    fun `the models are listed with their package key and their whole entry`() {
        val parsed = DesktopReleaseManifest.parse(manifest(models = "[${model()},${model("e5-small-v2", "3")}]"))
        assertEquals(listOf("bge-small-en-v1.5", "e5-small-v2"), parsed.models.map { it.id })
        val bge = parsed.models[0]
        assertEquals("1", bge.version)
        assertEquals("models/bge-small-en-v1.5/1/package.zip", bge.packageKey)
        assertEquals(JsonPrimitive(384), bge.entry["dims"])
        assertEquals("onnx/model_quantized.onnx", bge.entry["variants"]!!.jsonObject["int8"]!!.jsonPrimitive.content)
        assertEquals(2, bge.entry["files"]!!.jsonArray.size)
        assertEquals("2026-12-22T12:00:00Z", bge.entry["pubDate"]!!.jsonPrimitive.content)
        assertEquals("3", parsed.models[1].version)
    }

    @Test
    fun `a model entry the app couldn't download is left out, the others kept, and the feed still parses`() {
        val malformed = listOf(
            "\"a string\"",
            "{}",
            model(id = "has space"),
            model().replace("\"version\":\"1\"", "\"version\":\"\""),
            model().replace("\"package\":\"models/bge-small-en-v1.5/1/package.zip\"", "\"package\":\" \""),
            model().replace("\"dims\":384", "\"dims\":0"),
            model().replace("\"maxTokens\":512", "\"maxTokens\":\"512\""),
            model().replace("\"bytes\":30000000", "\"bytes\":null"),
            model().replace(Regex("\"files\":\\[.*?\\],"), "\"files\":[],"),
        )
        malformed.forEach { entry ->
            val parsed = DesktopReleaseManifest.parse(manifest(models = "[$entry,${model("e5-small-v2")}]"))
            assertEquals(listOf("e5-small-v2"), parsed.models.map { it.id }, entry)
            assertEquals(DesktopVersion(0, 2, 1), parsed.current.version, entry)
        }
    }

    @Test
    fun `models that aren't a list are none, and the feed still parses`() {
        val parsed = DesktopReleaseManifest.parse(manifest(models = """{"bge":{}}"""))
        assertEquals(emptyList(), parsed.models)
        assertEquals(DesktopVersion(0, 2, 1), parsed.current.version)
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
