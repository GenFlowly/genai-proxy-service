package com.genflowly.activity.admin

import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_ID
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_WEB_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.GetHelpersResponse
import com.genflowly.models.api.Helper
import com.genflowly.models.api.NewAgentNode
import com.genflowly.repository.AdminAuditLogRepository
import com.genflowly.service.AdminAuditService
import com.genflowly.service.AgentSpecFixture
import com.genflowly.service.AgentVersionAdapter
import com.genflowly.service.VersioningService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.put
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import java.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The admin API that edits System agents: their versions, the admin's own
 * draft, Commit and Restore, and the helper library they call. The real
 * routes, guard, audit, versioning system and helper service, over the
 * in-memory agent and helper stores.
 */
class SystemAgentEditingRoutesTest {

    private val world = AdminTestWorld(rateLimiter = AdminRateLimiter(6_000, 1_000))
    private val fixture = AgentSpecFixture()
    private val versioning = VersioningService(
        fixture.versionStore.repo, null, listOf(AgentVersionAdapter(fixture.graphService, fixture.specService)),
    )
    private val now = Instant.parse("2026-12-22T09:00:00Z")
    private val auditRepo = mockk<AdminAuditLogRepository>()
    private val audited = mutableListOf<AdminAuditEntry>()
    private val audit = AdminAuditService(auditRepo, CoroutineScope(Dispatchers.Unconfined)) { now }

    init {
        coEvery { auditRepo.put(any(), any()) } answers { audited += firstArg<AdminAuditEntry>() }
    }

    private fun ApplicationTestBuilder.setUp() {
        with(world) { installServerBasics() }
        val guard = AdminGuard(world.profiles, world.appConfig, AdminRateLimiter(6_000, 1_000), audit)
        routing {
            registerSystemAgentVersionRoutes(versioning, guard)
            registerSystemHelperRoutes(fixture.helperService, guard)
        }
    }

    private fun agent(owner: String) = runBlocking {
        fixture.graphService.createGraphAgent(
            owner,
            CreateGraphAgentRequest(
                name = "Title maker", maxIterations = 3, entryPoint = "a", isDefault = false,
                edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
                nodes = listOf(
                    NewAgentNode(tempId = "a", nodeType = "RESPONSE_GENERATOR", name = "Write",
                        config = """{"output_key":"generated_response","input_template":"{original_query}"}"""),
                ),
            ),
        )
    }

    private fun draftOf(name: String, nodeId: String, config: String = """{"output_key":"generated_response","input_template":"{original_query}"}""") =
        """{"name":"$name","maxIterations":3,"entryPoint":"$nodeId","edges":"{\"edges\":[{\"from\":\"$nodeId\",\"to\":\"__end__\"}]}",
            "nodes":[{"nodeId":"$nodeId","nodeType":"RESPONSE_GENERATOR","name":"Write","config":${Json.encodeToString(String.serializer(), config)}}]}"""

    private suspend fun ApplicationTestBuilder.send(method: String, path: String, body: String? = null, token: String? = ADMIN_TOKEN): HttpResponse {
        val build: io.ktor.client.request.HttpRequestBuilder.() -> Unit = {
            token?.let { bearerAuth(it) }
            if (body != null) {
                contentType(ContentType.Application.Json)
                setBody(body)
            }
        }
        return when (method) {
            "GET" -> client.get(path, build)
            "POST" -> client.post(path, build)
            "PUT" -> client.put(path, build)
            else -> client.delete(path, build)
        }
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private suspend fun HttpResponse.code(): String? = json()["code"]?.jsonPrimitive?.content

    @Test
    fun `an admin drafts a System agent, commits it with a message, and the history says who and why, all audited`() = testApplication {
        setUp()
        val system = agent("System")
        val nodeId = system.nodes.single().nodeId
        val base = "/api/v1/admin/agents/${system.graphId}"

        val saved = send("PUT", "$base/draft", """{"baseVersion":1,"rev":null,"snapshot":${draftOf("Title maker v2", nodeId)}}""")
        assertEquals(HttpStatusCode.OK, saved.status, saved.bodyAsText())
        val rev = saved.json().getValue("draft").jsonObject.getValue("rev").jsonPrimitive.long
        assertEquals(rev, send("GET", "$base/draft").json().getValue("draft").jsonObject.getValue("rev").jsonPrimitive.long)

        val committed = send("POST", "$base/commit", """{"rev":$rev,"message":"Shorter titles"}""")
        assertEquals(HttpStatusCode.OK to 2L, committed.status to committed.json().getValue("version").jsonPrimitive.long)
        assertEquals("Title maker v2", fixture.graphService.getAgent("CU-ANYONE", system.graphId).name)

        val history = send("GET", "$base/versions").json()
        val newest = history.getValue("versions").jsonArray.first().jsonObject
        assertEquals(
            listOf("2", "ADMIN", ADMIN_ID, "Shorter titles"),
            listOf("version", "reason", "authorId", "message").map { newest.getValue(it).jsonPrimitive.content },
        )
        assertTrue(send("GET", "$base/versions/1").json().getValue("text").jsonPrimitive.content.contains("Title maker"))

        assertEquals(listOf("PUT", "POST"), audited.map { it.method })
        assertEquals(listOf(system.graphId, system.graphId), audited.map { it.targetId })
        assertEquals(listOf(ADMIN_ID, ADMIN_ID), audited.map { it.adminCustomerId })
        assertEquals(listOf("/api/v1/admin/agents/{graphId}/draft", "/api/v1/admin/agents/{graphId}/commit"), audited.map { it.route })
        assertEquals(listOf("ok", "ok"), audited.map { it.outcome })
    }

    @Test
    fun `an admin restores an old version into the draft and discards a draft`() = testApplication {
        setUp()
        val system = agent("System")
        val nodeId = system.nodes.single().nodeId
        val base = "/api/v1/admin/agents/${system.graphId}"
        val rev = send("PUT", "$base/draft", """{"baseVersion":1,"rev":null,"snapshot":${draftOf("Renamed", nodeId)}}""")
            .json().getValue("draft").jsonObject.getValue("rev").jsonPrimitive.long
        send("POST", "$base/commit", """{"rev":$rev}""")

        val restored = send("POST", "$base/restore", """{"version":1,"rev":null}""")
        assertEquals(HttpStatusCode.OK, restored.status, restored.bodyAsText())
        val draft = restored.json().getValue("draft").jsonObject
        assertEquals("1" to "2", draft.getValue("restoredFrom").jsonPrimitive.content to draft.getValue("baseVersion").jsonPrimitive.content)
        assertEquals("Title maker", restored.json().getValue("snapshot").jsonObject.getValue("name").jsonPrimitive.content)

        assertEquals(HttpStatusCode.Conflict, send("DELETE", "$base/draft").status)
        assertEquals(HttpStatusCode.BadRequest, send("DELETE", "$base/draft?rev=latest").status)
        assertEquals("1", send("GET", "$base/draft").json().getValue("draft").jsonObject["restoredFrom"]?.jsonPrimitive?.content)

        val discarded = send("DELETE", "$base/draft?rev=${draft.getValue("rev").jsonPrimitive.long}")
        assertEquals(HttpStatusCode.OK, discarded.status)
        assertEquals(null, send("GET", "$base/draft").json()["snapshot"]?.takeIf { it !is kotlinx.serialization.json.JsonNull })
        assertEquals(listOf("PUT", "POST", "POST", "DELETE", "DELETE", "DELETE"), audited.map { it.method })
    }

    @Test
    fun `a commit the agent checks refuse comes back with its issues, and a stale draft with a code`() = testApplication {
        setUp()
        val system = agent("System")
        val nodeId = system.nodes.single().nodeId
        val base = "/api/v1/admin/agents/${system.graphId}"
        val broken = draftOf("Title maker", nodeId).replace("\"entryPoint\":\"$nodeId\"", "\"entryPoint\":\"nowhere\"")
        val rev = send("PUT", "$base/draft", """{"baseVersion":1,"rev":null,"snapshot":$broken}""")
            .json().getValue("draft").jsonObject.getValue("rev").jsonPrimitive.long

        val refused = send("POST", "$base/commit", """{"rev":$rev}""")
        assertEquals(HttpStatusCode.BadRequest, refused.status, refused.bodyAsText())
        assertTrue(refused.json().getValue("issues").jsonArray.isNotEmpty(), refused.bodyAsText())
        assertEquals("Title maker", fixture.graphService.getAgent("CU-ANYONE", system.graphId).name)

        val stale = send("POST", "$base/commit", """{"rev":${rev + 5}}""")
        assertEquals(HttpStatusCode.Conflict to "VERSION_DRAFT_CHANGED", stale.status to stale.code())
        assertEquals(listOf(400, 409), audited.drop(1).map { it.status })
    }

    @Test
    fun `only System agents are found, so a customer's agent or an unknown one is a 404 with a code`() = testApplication {
        setUp()
        val own = agent("CU-SOMEONE")

        listOf(
            send("GET", "/api/v1/admin/agents/${own.graphId}/versions"),
            send("PUT", "/api/v1/admin/agents/${own.graphId}/draft", """{"baseVersion":1,"rev":null,"snapshot":${draftOf("Mine now", own.nodes.single().nodeId)}}"""),
            send("GET", "/api/v1/admin/agents/GRP-MISSING/draft"),
        ).forEach { response ->
            assertEquals(HttpStatusCode.NotFound to "VERSION_ITEM_NOT_FOUND", response.status to response.code(), response.bodyAsText())
        }
        assertEquals("Title maker", fixture.graphService.getAgent("CU-SOMEONE", own.graphId).name)
    }

    @Test
    fun `nobody but an admin on the admin panel reaches these routes, and nothing is written`() = testApplication {
        setUp()
        val system = agent("System")
        val base = "/api/v1/admin/agents/${system.graphId}"
        val draft = """{"baseVersion":1,"rev":null,"snapshot":${draftOf("Hijacked", system.nodes.single().nodeId)}}"""
        val calls = listOf(
            "GET" to "$base/versions", "GET" to "$base/versions/1", "GET" to "$base/draft", "PUT" to "$base/draft",
            "DELETE" to "$base/draft", "POST" to "$base/commit", "POST" to "$base/restore",
            "GET" to "/api/v1/admin/helpers", "POST" to "/api/v1/admin/helpers",
            "PUT" to "/api/v1/admin/helpers/HLP_X", "DELETE" to "/api/v1/admin/helpers/HLP_X",
        )
        val bodies = mapOf("$base/draft" to draft, "$base/commit" to """{"rev":1}""", "$base/restore" to """{"version":1}""",
            "/api/v1/admin/helpers" to CHECKER, "/api/v1/admin/helpers/HLP_X" to CHECKER)

        calls.forEach { (method, path) ->
            val body = bodies[path].takeIf { method != "GET" && method != "DELETE" }
            val user = send(method, path, body, USER_TOKEN)
            assertEquals(HttpStatusCode.Forbidden to "ADMIN_ACCESS_REQUIRED", user.status to user.code(), "$method $path")
            val webApp = send(method, path, body, ADMIN_WEB_TOKEN)
            assertEquals(HttpStatusCode.Forbidden to "ADMIN_CLIENT_NOT_ALLOWED", webApp.status to webApp.code(), "$method $path")
            val anonymous = send(method, path, body, token = null)
            assertEquals(HttpStatusCode.Unauthorized, anonymous.status, "$method $path")
        }
        assertEquals("Title maker", fixture.graphService.getAgent("CU-ANYONE", system.graphId).name)
        assertTrue(fixture.versionStore.drafts.isEmpty())
        assertTrue(fixture.helpers.isEmpty())
        assertTrue(audited.isEmpty(), "refused requests are not audited as an admin's: $audited")
    }

    @Test
    fun `the System helper library lists built-ins once, then System's own with the System agents that use them`() = testApplication {
        setUp()
        val builtIn = fixture.helperService.builtIns.first()
        fixture.addHelper("System", builtIn.copy(builtIn = false))
        fixture.addHelper("System", Helper(id = "HLP_SYS", name = "fact checker", description = "Checks one claim."))
        fixture.addHelper("CU-SOMEONE", Helper(id = "HLP_THEIRS", name = "theirs", description = "A customer's."))
        val system = agent("System")
        val nodeId = system.nodes.single().nodeId
        val rev = send("PUT", "/api/v1/admin/agents/${system.graphId}/draft",
            """{"baseVersion":1,"rev":null,"snapshot":${draftOf("Title maker", nodeId, """{"output_key":"generated_response","helperIds":["HLP_SYS"]}""")}}""")
            .json().getValue("draft").jsonObject.getValue("rev").jsonPrimitive.long
        assertEquals(HttpStatusCode.OK, send("POST", "/api/v1/admin/agents/${system.graphId}/commit", """{"rev":$rev}""").status)

        val list = Json { ignoreUnknownKeys = true }.decodeFromString<GetHelpersResponse>(send("GET", "/api/v1/admin/helpers").bodyAsText())

        assertEquals(fixture.helperService.builtIns.map { it.id } + "HLP_SYS", list.helpers.map { it.id })
        assertEquals(listOf(system.graphId), list.helpers.last().usedBy.map { it.agentId })
    }

    @Test
    fun `an admin creates, changes and deletes a System helper, while built-ins stay read-only and one in use stays`() = testApplication {
        setUp()
        val created = send("POST", "/api/v1/admin/helpers", CHECKER)
        assertEquals(HttpStatusCode.OK, created.status, created.bodyAsText())
        val id = created.json().getValue("id").jsonPrimitive.content
        assertEquals("checker", fixture.helpers["System" to id]?.name)

        val changed = send("PUT", "/api/v1/admin/helpers/$id", CHECKER.replace("Checks one claim.", "Checks two claims."))
        assertEquals(HttpStatusCode.OK, changed.status)
        assertEquals("Checks two claims.", fixture.helpers["System" to id]?.description)

        val builtIn = send("PUT", "/api/v1/admin/helpers/HLP_GENERAL", CHECKER)
        assertEquals(HttpStatusCode.Forbidden to "HELPER_BUILT_IN_READ_ONLY", builtIn.status to builtIn.code())

        val system = agent("System")
        val rev = send("PUT", "/api/v1/admin/agents/${system.graphId}/draft",
            """{"baseVersion":1,"rev":null,"snapshot":${draftOf("Title maker", system.nodes.single().nodeId, """{"output_key":"generated_response","helperIds":["$id"]}""")}}""")
            .json().getValue("draft").jsonObject.getValue("rev").jsonPrimitive.long
        send("POST", "/api/v1/admin/agents/${system.graphId}/commit", """{"rev":$rev}""")
        val inUse = send("DELETE", "/api/v1/admin/helpers/$id")
        assertEquals(HttpStatusCode.Conflict to "HELPER_IN_USE", inUse.status to inUse.code())
        assertEquals(listOf(system.graphId), inUse.json().getValue("usedBy").jsonArray.map { it.jsonObject.getValue("agentId").jsonPrimitive.content })

        val unused = send("POST", "/api/v1/admin/helpers", CHECKER.replace("checker", "spare"))
        val spareId = unused.json().getValue("id").jsonPrimitive.content
        assertEquals(HttpStatusCode.NoContent, send("DELETE", "/api/v1/admin/helpers/$spareId").status)
        assertEquals(null, fixture.helpers["System" to spareId])

        val helperCalls = audited.filter { it.route.startsWith("/api/v1/admin/helpers") }
        assertEquals(
            listOf("POST" to id, "PUT" to id, "PUT" to "HLP_GENERAL", "DELETE" to id, "POST" to spareId, "DELETE" to spareId),
            helperCalls.map { it.method to it.targetId },
        )
        assertEquals(listOf(200, 200, 403, 409, 200, 204), helperCalls.map { it.status })
    }

    private companion object {
        const val CHECKER = """{"name":"checker","description":"Checks one claim.","tools":["web_search"],"maxRounds":4}"""
    }
}
