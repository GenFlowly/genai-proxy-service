package com.genflowly.config

import ch.qos.logback.classic.Level
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.classic.spi.ThrowableProxyUtil
import ch.qos.logback.core.read.ListAppender
import com.genflowly.Routes
import com.genflowly.activity.project.registerProjectRoutes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.MemoryMessage
import com.genflowly.messages.ProjectMessage
import com.genflowly.messages.notFound
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.service.ProjectService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.NotFoundException
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.response.respond
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import org.slf4j.LoggerFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A 500 carries the code and the request id, never the failure's text, on every route: a route's
 * own catch-all, a failure no route caught, and a coded 5xx. The failure is logged once, under the
 * request id, with its messages redacted.
 */
class InternalErrorsTest {

    private val projectService = mockk<ProjectService>()

    /** Words a failure's message carries that must never reach a client: a table, a class, a key (built at run time for the secret scan). */
    private val secretKey = "sk-proj-" + ('a'..'z').joinToString("") + (0..9).joinToString("")
    private val failureText = "Requested resource not found: Table: CustomerProfile, key $secretKey"

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        application {
            configureRequestIds()
            configureRequestErrors()
        }
        install(Authentication) {
            bearer("apiKey") { authenticate { ApiKeyPrincipal("CU-1") } }
            bearer("auth0") { authenticate { null } }
        }
        routing {
            registerProjectRoutes(projectService, mockk(relaxed = true), mockk(relaxed = true))
            get("/caught") {
                try {
                    error(failureText)
                } catch (e: Exception) {
                    call.respondInternalError(e)
                }
            }
            get("/uncaught") { throw IllegalStateException(failureText, RuntimeException("cause: $secretKey")) }
            get("/ktor-not-found") { throw NotFoundException("no such thing") }
            get("/coded-5xx") { call.respondMessage(HttpStatusCode.ServiceUnavailable, MemoryMessage.MEMORY_LEARNED_FACTS_FETCH_FAILED, detail = failureText) }
            get("/error-5xx") { call.respondError(HttpStatusCode.ServiceUnavailable, IllegalStateException(failureText), GeneralMessage.INTERNAL_ERROR) }
            get("/coded-4xx") { call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST, detail = "bad name") }
            get("/answered-then-failed") {
                try {
                    call.respond(HttpStatusCode.Forbidden, "no")
                    error(failureText)
                } catch (e: Exception) {
                    call.respondInternalError(e)
                }
            }
            get("/coded-escaped") {
                try {
                    notFound(ProjectMessage.PROJECT_NOT_FOUND)
                } catch (e: Exception) {
                    call.respondInternalError(e)
                }
            }
        }
    }

    private fun HttpResponse.json(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    /** A string field's value; null when absent or JSON null. */
    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull

    /** A 500-class reply: [code], the request id in the body equal to the header's, and none of the failure's words. */
    private suspend fun HttpResponse.assertServerError(status: HttpStatusCode, code: String, requestId: String? = null) {
        val text = bodyAsText()
        assertEquals(status, this.status, text)
        val body = json(text)
        assertEquals(code, body.text("code"), text)
        val header = headers[HttpHeaders.XRequestId]
        assertNotNull(header, "X-Request-Id on the reply")
        requestId?.let { assertEquals(it, header) }
        assertEquals(header, body.text("requestId"), text)
        assertNull(body.text("detail"), text)
        listOf("CustomerProfile", "Requested resource", "sk-proj", secretKey, "IllegalStateException", "com.genflowly", "cause:").forEach {
            assertFalse(it in text, "\"$it\" in $text")
        }
    }

    private suspend fun captureLogs(block: suspend () -> Unit): List<ILoggingEvent> {
        val root = LoggerFactory.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME) as ch.qos.logback.classic.Logger
        val appender = ListAppender<ILoggingEvent>().apply { start() }
        val previous = root.level
        root.level = Level.ALL
        root.addAppender(appender)
        try {
            block()
        } finally {
            root.detachAppender(appender)
            root.level = previous
        }
        return appender.list.toList()
    }

    private fun List<ILoggingEvent>.failures() = filter { it.loggerName == "com.genflowly.messages.InternalError" }

    @Test
    fun `a real route's unexpected failure is a 500 with the code and the request id, never the exception text`() = testApplication {
        setUp()
        coEvery { projectService.createProject(any(), any()) } throws IllegalStateException(failureText)

        val logs = captureLogs {
            client.post(Routes.CREATE_PROJECT) {
                bearerAuth("gfy_test")
                header(HttpHeaders.XRequestId, "req-project-1")
                contentType(ContentType.Application.Json)
                setBody("""{"name":"Plans"}""")
            }.assertServerError(HttpStatusCode.InternalServerError, "INTERNAL_ERROR", requestId = "req-project-1")
        }

        val failure = logs.failures().single()
        assertEquals(Level.ERROR, failure.level)
        assertEquals("req-project-1", failure.mdcPropertyMap["request_id"])
        assertTrue("POST ${Routes.CREATE_PROJECT}" in failure.formattedMessage, failure.formattedMessage)
        val logged = ThrowableProxyUtil.asString(failure.throwableProxy)
        assertTrue("IllegalStateException" in logged, logged)
        assertTrue("CustomerProfile" in logged, "the log keeps what the client doesn't get: $logged")
        assertFalse(secretKey in logged, logged)
        assertTrue("ProjectService" in logged || "ProjectActivity" in logged || "at " in logged, "stack kept: $logged")
    }

    @Test
    fun `a route's catch-all answers the code and the request id`() = testApplication {
        setUp()
        client.get("/caught").assertServerError(HttpStatusCode.InternalServerError, "INTERNAL_ERROR")
    }

    @Test
    fun `a failure no route caught is answered the same way and logged once, redacted, under the request id`() = testApplication {
        setUp()
        val logs = captureLogs {
            client.get("/uncaught") { header(HttpHeaders.XRequestId, "req-uncaught") }
                .assertServerError(HttpStatusCode.InternalServerError, "INTERNAL_ERROR", requestId = "req-uncaught")
        }
        val failure = logs.failures().single()
        assertEquals("req-uncaught", failure.mdcPropertyMap["request_id"])
        val logged = ThrowableProxyUtil.asString(failure.throwableProxy)
        assertTrue("Caused by" in logged && "RuntimeException" in logged, logged)
        assertFalse(secretKey in logged, logged)
    }

    @Test
    fun `a failure Ktor maps to its own status keeps it`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.NotFound, client.get("/ktor-not-found").status)
    }

    @Test
    fun `a coded 5xx drops any detail and carries the request id`() = testApplication {
        setUp()
        client.get("/coded-5xx").assertServerError(HttpStatusCode.ServiceUnavailable, "MEMORY_LEARNED_FACTS_FETCH_FAILED")
        client.get("/error-5xx").assertServerError(HttpStatusCode.ServiceUnavailable, "INTERNAL_ERROR")
    }

    @Test
    fun `a failure that carries its own code keeps the code`() = testApplication {
        setUp()
        client.get("/coded-escaped").assertServerError(HttpStatusCode.InternalServerError, "PROJECT_NOT_FOUND")
    }

    @Test
    fun `a 4xx keeps its detail and has no request id in the body`() = testApplication {
        setUp()
        val response = client.get("/coded-4xx")
        val text = response.bodyAsText()
        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals("bad name", response.json(text).text("detail"))
        assertFalse("requestId" in text, text)
    }

    @Test
    fun `a failure after the response went out answers nothing more and is a warning`() = testApplication {
        setUp()
        val logs = captureLogs {
            val response = client.get("/answered-then-failed")
            assertEquals(HttpStatusCode.Forbidden, response.status)
            assertEquals("no", response.bodyAsText())
        }
        assertEquals(Level.WARN, logs.failures().single().level)
    }
}
