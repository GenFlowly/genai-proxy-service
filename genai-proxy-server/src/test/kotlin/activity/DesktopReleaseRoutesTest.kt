package com.genflowly.activity

import com.genflowly.activity.desktop.registerDesktopReleaseRoutes
import com.genflowly.di.AppScope
import com.genflowly.providers.S3Provider
import com.genflowly.service.DesktopReleaseService
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.time.Duration
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The Mac app's public release routes over a mocked releases bucket: the feed, the download, and
 * the 404 when there is no release. Nobody signs in.
 */
class DesktopReleaseRoutesTest {

    private val store = mockk<S3Provider>()
    private val scope = AppScope()
    private val sha = "c".repeat(64)
    private var manifest: String? = """{"currentRelease":"0.2.1","minimumVersion":"0.2.0","releases":[
        {"version":"0.2.1","build":"57","pubDate":"2026-12-22T10:00:00Z","arch":"arm64","notes":"Updates now arrive inside the app.",
         "zip":"0.2.1/Unbiase Code-0.2.1.zip","dmg":"0.2.1/Unbiase Code-0.2.1.dmg"}],
        "models":[{"id":"bge-small-en-v1.5","version":"1","name":"BGE small (English)","dims":384,"maxTokens":512,"pooling":"cls",
         "license":"MIT","documentPrefix":"","queryPrefix":"query: ","variants":{"int8":"onnx/model_quantized.onnx"},
         "files":[{"path":"onnx/model_quantized.onnx","size":34000000,"sha256":"$sha"}],
         "bytes":30000000,"sha256":"$sha","package":"models/bge-small-en-v1.5/1/package.zip","pubDate":"2026-12-22T12:00:00Z"}],
        "engines":[{"version":"1.0.0","bytes":175000000,"sha256":"$sha","manifestSha256":"$sha","minimumMacOS":"14.0",
         "package":"engines/1.0.0/engine.zip","pubDate":"2026-12-24T12:00:00Z"}]}"""

    init {
        coEvery { store.getText("releases.json") } answers { manifest }
        coEvery { store.presignGet(any(), any()) } answers {
            "https://releases.s3.example/${firstArg<String>()}?X-Amz-Expires=${secondArg<Duration>().seconds}&X-Amz-Signature=abc"
        }
    }

    @AfterTest
    fun tearDown() = scope.shutdown()

    private fun ApplicationTestBuilder.setUp(service: DesktopReleaseService = DesktopReleaseService(store, scope)) {
        install(ContentNegotiation) { json() }
        // Signing in is refused outright: the release routes must never ask.
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { null } }
        }
        routing { registerDesktopReleaseRoutes(service) }
    }

    private suspend fun HttpResponse.code(): String? = Json.parseToJsonElement(bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content

    @Test
    fun `the feed answers without a sign-in, never to be stored`() = testApplication {
        setUp()
        val response = client.get("/api/v1/desktop/releases")
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("no-store", response.headers[HttpHeaders.CacheControl])
        val feed = Json.parseToJsonElement(response.bodyAsText()).jsonObject
        assertEquals("0.2.1", feed["currentRelease"]!!.jsonPrimitive.content)
        assertEquals("0.2.0", feed["minimumVersion"]!!.jsonPrimitive.content)
        val entry = feed["releases"]!!.jsonArray.single().jsonObject
        assertEquals("arm64", entry["arch"]!!.jsonPrimitive.content)
        val update = entry["updateTo"]!!.jsonObject
        assertEquals("arm64", update["arch"]!!.jsonPrimitive.content)
        assertEquals(
            "https://releases.s3.example/0.2.1/Unbiase Code-0.2.1.zip?X-Amz-Expires=3600&X-Amz-Signature=abc",
            update["url"]!!.jsonPrimitive.content,
        )
    }

    @Test
    fun `the feed lists the model packages with a packageUrl relative to it`() = testApplication {
        setUp()
        val feed = Json.parseToJsonElement(client.get("/api/v1/desktop/releases").bodyAsText()).jsonObject
        val model = feed["models"]!!.jsonArray.single().jsonObject
        assertEquals("bge-small-en-v1.5", model["id"]!!.jsonPrimitive.content)
        assertEquals("1", model["version"]!!.jsonPrimitive.content)
        assertEquals("/api/v1/desktop/releases/download?model=bge-small-en-v1.5&version=1", model["packageUrl"]!!.jsonPrimitive.content)
        assertEquals(sha, model["sha256"]!!.jsonPrimitive.content)
        assertEquals(1, model["files"]!!.jsonArray.size)
        assertEquals(null, model["package"])
    }

    @Test
    fun `both routes answer with no Authorization header, and with a token the server doesn't know`() = testApplication {
        setUp()
        val noRedirects = createClient { followRedirects = false }
        val modelDownload = "/api/v1/desktop/releases/download?model=bge-small-en-v1.5&version=1"
        assertEquals(HttpStatusCode.OK, noRedirects.get("/api/v1/desktop/releases").status)
        assertEquals(HttpStatusCode.Found, noRedirects.get("/api/v1/desktop/releases/download").status)
        assertEquals(HttpStatusCode.Found, noRedirects.get(modelDownload).status)
        assertEquals(HttpStatusCode.OK, noRedirects.get("/api/v1/desktop/releases") { header(HttpHeaders.Authorization, "Bearer not-a-token") }.status)
        assertEquals(HttpStatusCode.Found, noRedirects.get("/api/v1/desktop/releases/download") { header(HttpHeaders.Authorization, "Bearer not-a-token") }.status)
        assertEquals(HttpStatusCode.Found, noRedirects.get(modelDownload) { header(HttpHeaders.Authorization, "Bearer not-a-token") }.status)
    }

    @Test
    fun `a model package download is a 302 to its zip, with the link in Location only`() = testApplication {
        setUp()
        val noRedirects = createClient { followRedirects = false }
        val response = noRedirects.get("/api/v1/desktop/releases/download?model=bge-small-en-v1.5&version=1")
        assertEquals(HttpStatusCode.Found, response.status)
        assertEquals(
            "https://releases.s3.example/models/bge-small-en-v1.5/1/package.zip?X-Amz-Expires=3600&X-Amz-Signature=abc",
            response.headers[HttpHeaders.Location],
        )
        assertEquals("no-store", response.headers[HttpHeaders.CacheControl])
        assertEquals("", response.bodyAsText())
    }

    @Test
    fun `an engine package download is a 302 to its zip, and a version the feed doesn't list is 404 with its own code`() = testApplication {
        setUp()
        val noRedirects = createClient { followRedirects = false }
        val found = noRedirects.get("/api/v1/desktop/releases/download?engine=1.0.0")
        assertEquals(HttpStatusCode.Found, found.status)
        assertEquals("https://releases.s3.example/engines/1.0.0/engine.zip?X-Amz-Expires=3600&X-Amz-Signature=abc", found.headers[HttpHeaders.Location])
        assertEquals("no-store", found.headers[HttpHeaders.CacheControl])
        val missing = noRedirects.get("/api/v1/desktop/releases/download?engine=9.9.9")
        assertEquals(HttpStatusCode.NotFound, missing.status)
        assertEquals("DESKTOP_ENGINE_UNAVAILABLE", missing.code())
        val feed = Json.parseToJsonElement(noRedirects.get("/api/v1/desktop/releases").bodyAsText()).jsonObject
        assertEquals("/api/v1/desktop/releases/download?engine=1.0.0", feed["engines"]!!.jsonArray.single().jsonObject["packageUrl"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a model or version the feed doesn't list is 404 with its own code`() = testApplication {
        setUp()
        val noRedirects = createClient { followRedirects = false }
        listOf(
            "/api/v1/desktop/releases/download?model=bge-small-en-v1.5&version=2",
            "/api/v1/desktop/releases/download?model=e5-small-v2&version=1",
            "/api/v1/desktop/releases/download?model=bge-small-en-v1.5",
            "/api/v1/desktop/releases/download?version=1",
        ).forEach { path ->
            val response = noRedirects.get(path)
            assertEquals(HttpStatusCode.NotFound, response.status, path)
            assertEquals("DESKTOP_MODEL_UNAVAILABLE", response.code(), path)
            assertEquals(null, response.headers[HttpHeaders.Location], path)
            assertEquals("no-store", response.headers[HttpHeaders.CacheControl], path)
        }
        val body = Json.parseToJsonElement(noRedirects.get("/api/v1/desktop/releases/download?model=e5-small-v2&version=1").bodyAsText()).jsonObject
        assertEquals("e5-small-v2", body["params"]!!.jsonObject["model"]!!.jsonPrimitive.content)
        assertEquals("1", body["params"]!!.jsonObject["version"]!!.jsonPrimitive.content)
    }

    @Test
    fun `the download is a 302 to the DMG, with the link in Location only`() = testApplication {
        setUp()
        val noRedirects = createClient { followRedirects = false }
        val response = noRedirects.get("/api/v1/desktop/releases/download")
        assertEquals(HttpStatusCode.Found, response.status)
        assertEquals(
            "https://releases.s3.example/0.2.1/Unbiase Code-0.2.1.dmg?X-Amz-Expires=900&X-Amz-Signature=abc",
            response.headers[HttpHeaders.Location],
        )
        assertEquals("no-store", response.headers[HttpHeaders.CacheControl])
        assertEquals("", response.bodyAsText())
    }

    @Test
    fun `without the bucket both routes are 404 with the code`() = testApplication {
        setUp(DesktopReleaseService(null, scope))
        val noRedirects = createClient { followRedirects = false }
        listOf("/api/v1/desktop/releases", "/api/v1/desktop/releases/download", "/api/v1/desktop/releases/download?model=bge-small-en-v1.5&version=1").forEach { path ->
            val response = noRedirects.get(path)
            assertEquals(HttpStatusCode.NotFound, response.status, path)
            assertEquals("DESKTOP_RELEASES_UNAVAILABLE", response.code(), path)
            assertEquals(null, response.headers[HttpHeaders.Location], path)
        }
    }

    @Test
    fun `without a manifest both routes are 404 with the code`() = testApplication {
        manifest = null
        setUp()
        val noRedirects = createClient { followRedirects = false }
        assertEquals("DESKTOP_RELEASES_UNAVAILABLE", noRedirects.get("/api/v1/desktop/releases").code())
        assertEquals("DESKTOP_RELEASES_UNAVAILABLE", noRedirects.get("/api/v1/desktop/releases/download").code())
        assertEquals("DESKTOP_RELEASES_UNAVAILABLE", noRedirects.get("/api/v1/desktop/releases/download?model=bge-small-en-v1.5&version=1").code())
    }

    @Test
    fun `a malformed manifest is 404 with the code`() = testApplication {
        manifest = """{"currentRelease":"latest","releases":[]}"""
        setUp()
        val response = client.get("/api/v1/desktop/releases")
        assertEquals(HttpStatusCode.NotFound, response.status)
        assertEquals("DESKTOP_RELEASES_UNAVAILABLE", response.code())
    }
}
