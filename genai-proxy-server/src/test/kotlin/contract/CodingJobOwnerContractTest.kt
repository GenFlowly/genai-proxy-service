package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.activity.coding.registerCodingJobRecordRoutes
import com.genflowly.activity.desktop.registerDesktopRunnerRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Conversation
import com.genflowly.models.ShareRole
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.CodingReply
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.AgentSpecFixture
import com.genflowly.service.BuildSyncService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.core.SdkBytes
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import java.util.UUID
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A coding job's record belongs to the account that ran it: its events, diff and connector calls
 * through every write a runner and the Build sync make, every read, and every deletion, while
 * other accounts have jobs by the same id. The retrieval server is a mock that knows Ada's jobs
 * on her two Macs only.
 */
@Tag("contract")
class CodingJobOwnerContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("CodingJobOwnerContractTest")
    private val sequence = BuildSyncSequenceRepository(ddb, logger)
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence)
    private val shares = ShareRepository(ddb, logger)
    private val audit = CodingAuditRepository(ddb, logger, { id, askedBy -> conversations.getConversationById(id, askedBy)?.customerId })
    private val fixture = AgentSpecFixture()
    private val sync = BuildSyncService(
        conversations, ProjectRepository(ddb, logger, sequence), mockk(), mockk(), fixture.graphRepo, fixture.graphService, fixture.specService, sequence, audit,
    )
    private val engine = mockk<CodingJobsClient>()
    private val chat = UUID.randomUUID().toString()
    private val run = "run_1"

    @BeforeTest
    fun setUp() = runBlocking<Unit> {
        DynamoDbLocal.recreate(
            CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROJECTS_TABLE, CUSTOMER_PREFERENCES_TABLE, CONTEXT_SNAPSHOTS_TABLE,
            CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE,
        )
        conversations.createConversation(Conversation(conversationId = chat, customerId = ADA, client = "REACT_APP"))
        shares.shareConversationWithCustomer(chat, VIEWER, ADA, ShareRole.VIEW)
        coEvery { engine.events(any(), any(), any(), any()) } returns CodingReply(404, """{"detail":{"error":"job not found"}}""")
        coEvery { engine.finish(any(), any(), any(), any()) } returns CodingReply(404, """{"detail":{"error":"job not found"}}""")
        coEvery { engine.events(ADA, any(), any(), any()) } returns CodingReply(200, """{"lastSeq":1}""")
        coEvery { engine.finish(ADA, any(), any(), any()) } returns CodingReply(200, "{}")
    }

    private fun s(value: String): AttributeValue = AttributeValue.fromS(value)
    private fun n(value: Int): AttributeValue = AttributeValue.fromN(value.toString())

    /** The keys everything under a job is stored by, over all accounts. */
    private fun itemKeys() = ddb.scan { it.tableName(CODING_JOB_EVENTS_TABLE).consistentRead(true) }.items().map { it.getValue("jobId").s() }
    private fun jobRows() = ddb.scan { it.tableName(CODING_JOBS_TABLE).consistentRead(true) }.items().map { it.getValue("customerId").s() }

    private fun event(seq: Int, text: String) = buildJsonObject { put("seq", seq); put("type", "message"); put("text", text) }

    private fun claimed(jobId: String) = Json.parseToJsonElement(
        """{"jobId":"$jobId","runId":"$run","nodeId":"N1","status":"running","prompt":"$ADA","settings":{"agent":"claude-code"},"preferences":{"conversationId":"$chat"}}"""
    ) as JsonObject

    private fun pushed(jobId: String, text: String, status: String, seqs: IntRange, diff: String? = null) = Json.parseToJsonElement(
        """{"jobs":[{"record":{"jobId":"$jobId","runId":"$run","runnerId":"$MAC_1","prompt":"$text","status":"$status","finalAnswer":"$text","ownItems":false},
            "events":[${seqs.joinToString(",") { event(it, "$text $it").toString() }}],"diffChunks":[${diff?.let { "\"$it\"" }.orEmpty()}]}]}"""
    ) as JsonObject

    /** A job's record, events, connector calls and diff as [customerId] reads them; null when there is none for them. */
    private data class Read(val prompt: String?, val events: List<String>, val calls: List<String>, val diff: String)

    private suspend fun ApplicationTestBuilder.read(customerId: String, jobId: String): Read? {
        val path = "/api/v1/coding-jobs/$jobId"
        val record = client.get(path) { bearerAuth(customerId) }
        val diff = client.get("$path/diff") { bearerAuth(customerId) }
        assertEquals(record.status, diff.status)
        if (record.status == HttpStatusCode.NotFound) return null
        assertEquals(HttpStatusCode.OK, record.status)
        val body = Json.parseToJsonElement(record.bodyAsText()).jsonObject
        return Read(
            body["job"]!!.jsonObject["prompt"]?.jsonPrimitive?.content,
            body["events"]!!.jsonArray.map { it.jsonObject["text"]!!.jsonPrimitive.content },
            body["mcpCalls"]!!.jsonArray.map { it.jsonObject["tool"]!!.jsonPrimitive.content },
            diff.bodyAsText(),
        )
    }

    private suspend fun ApplicationTestBuilder.send(customerId: String, runner: String, jobId: String, what: String, body: String) =
        client.post("/api/v1/desktop/runners/$runner/jobs/$jobId/$what") { bearerAuth(customerId); contentType(ContentType.Application.Json); setBody(body) }.status

    private suspend fun ApplicationTestBuilder.claim(jobId: String, runner: String = MAC_1) {
        coEvery { engine.nextJob(ADA, runner, any()) } returns CodingReply(200, claimed(jobId).toString())
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/desktop/runners/$runner/jobs/next?wait=0") { bearerAuth(ADA) }.status)
    }

    private suspend fun ApplicationTestBuilder.sendEvent(customerId: String, jobId: String, seq: Int, runner: String = MAC_1) =
        send(customerId, runner, jobId, "events", """{"events":[${event(seq, "$customerId $seq")}]}""")

    private suspend fun ApplicationTestBuilder.finish(customerId: String, jobId: String) =
        send(customerId, MAC_1, jobId, "finish", """{"result":{"finalAnswer":"$customerId","diff":"+ $customerId"}}""")

    private suspend fun call(customerId: String, jobId: String) {
        val number = assertNotNull(audit.reserveMcpCall(customerId, jobId, 10))
        audit.putMcpCall(customerId, jobId, number, buildJsonObject { put("tool", customerId) })
    }

    /** Everything [who] can write by [jobId]: two pushes, and what a runner sends. */
    private suspend fun ApplicationTestBuilder.writes(who: String, jobId: String) {
        assertEquals(emptyList(), sync.push(who, pushed(jobId, who, "running", 1..2)).rejected)
        assertEquals(emptyList(), sync.push(who, pushed(jobId, who, "finished", 2..3, "+ $who")).rejected)
        assertEquals(HttpStatusCode.NotFound, sendEvent(who, jobId, 4))
        assertEquals(HttpStatusCode.NotFound, finish(who, jobId))
        call(who, jobId)
    }

    private fun app(block: suspend ApplicationTestBuilder.() -> Unit) = testApplication {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        val profiles = mockk<CustomerProfileService>(relaxed = true)
        routing {
            registerDesktopRunnerRoutes(engine, profiles, audit)
            registerCodingJobRecordRoutes(audit, profiles)
        }
        block()
    }

    @Test
    fun `what each account writes by a job's id is its own, whoever writes when`() = app {
        for (who in listOf(VIEWER, STRANGER)) for (moment in 0..5) {
            val job = "job_${who.lowercase()}_$moment"
            val at = "$who at $moment"
            val steps: List<suspend () -> Unit> = listOf(
                { claim(job) },
                { assertEquals(HttpStatusCode.OK, sendEvent(ADA, job, 1)) },
                { call(ADA, job) },
                { assertEquals(HttpStatusCode.OK, sendEvent(ADA, job, 2)) },
                { assertEquals(HttpStatusCode.OK, finish(ADA, job)) },
            )
            steps.forEachIndexed { i, step ->
                if (i == moment) writes(who, job)
                step()
            }
            if (moment == steps.size) {
                assertNull(read(who, job), at)
                writes(who, job)
            }

            assertEquals(Read(ADA, listOf("$ADA 1", "$ADA 2"), listOf(ADA), "+ $ADA"), read(ADA, job), at)
            assertEquals(Read(who, (1..4).map { "$who $it" }, listOf(who), "+ $who"), read(who, job), at)
            assertNull(read(if (who == VIEWER) STRANGER else VIEWER, job), at)
            assertEquals(setOf("$ADA#$job", "$who#$job"), itemKeys().filter { it.endsWith(job) }.toSet(), at)
        }
    }

    @Test
    fun `a claim made again, and the account's other Mac, leave a job as it is`() = app {
        claim("job_1")
        sendEvent(ADA, "job_1", 1)
        claim("job_1")
        claim("job_1", MAC_2)
        assertNull(audit.putEvents(ADA, MAC_2, "job_1", listOf(event(2, "from the other Mac"))))
        sendEvent(ADA, "job_1", 2)
        assertEquals(listOf("$ADA 1", "$ADA 2"), read(ADA, "job_1")?.events)

        claim("job_2", MAC_2)
        sendEvent(ADA, "job_2", 1, MAC_2)
        assertEquals(listOf("$ADA 1"), read(ADA, "job_2")?.events)
        assertEquals(listOf("$ADA 1", "$ADA 2"), read(ADA, "job_1")?.events)
    }

    /** A running job of Ada's as it is stored without the mark: an event, a connector call and a diff by the bare job id. */
    private fun unmarked(jobId: String, more: Map<String, AttributeValue>) {
        ddb.putItem { put ->
            put.tableName(CODING_JOBS_TABLE).item(
                mapOf("customerId" to s(ADA), "jobId" to s(jobId), "status" to s("running"), "prompt" to s(ADA), "conversationId" to s(chat), "mcpCalls" to n(1)) + more
            )
        }
        for (item in listOf(
            mapOf("itemKey" to s("e#0000000001"), "seq" to n(1), "event" to s(event(1, "$ADA 1").toString())),
            mapOf("itemKey" to s("mcp#0001"), "call" to n(1), "record" to s("""{"tool":"$ADA"}""")),
            mapOf("itemKey" to s("diff#0000"), "data" to AttributeValue.fromB(SdkBytes.fromUtf8String("+ earlier"))),
        )) ddb.putItem { it.tableName(CODING_JOB_EVENTS_TABLE).item(item + ("jobId" to s(jobId))) }
    }

    @Test
    fun `a job without the mark goes on by its bare id, for its own account only`() = app {
        unmarked("job_cloud", mapOf("runnerId" to s(MAC_1)))
        unmarked("job_mac", mapOf("source" to s("mac"), "lastSeq" to n(1)))
        for (job in listOf("job_cloud", "job_mac")) {
            assertEquals(Read(ADA, listOf("$ADA 1"), listOf(ADA), "+ earlier"), read(ADA, job))
            writes(VIEWER, job)
            assertEquals(Read(ADA, listOf("$ADA 1"), listOf(ADA), "+ earlier"), read(ADA, job))
            call(ADA, job)
        }
        claim("job_cloud")
        assertEquals(HttpStatusCode.OK, sendEvent(ADA, "job_cloud", 2))
        assertEquals(HttpStatusCode.OK, finish(ADA, "job_cloud"))
        assertEquals(emptyList(), sync.push(ADA, pushed("job_mac", ADA, "finished", 1..2, "+ $ADA")).rejected)
        for (job in listOf("job_cloud", "job_mac")) {
            assertEquals(Read(ADA, listOf("$ADA 1", "$ADA 2"), listOf(ADA, ADA), "+ $ADA"), read(ADA, job))
            assertEquals(5, itemKeys().count { it == job })
            assertTrue(audit.deleteJob(VIEWER, job))
            assertEquals(Read(ADA, listOf("$ADA 1", "$ADA 2"), listOf(ADA, ADA), "+ $ADA"), read(ADA, job))
            assertTrue(audit.deleteJob(ADA, job))
        }
        assertEquals(emptyList(), itemKeys())
    }

    @Test
    fun `nothing is stored of a job the account has no record of, though another account has one`() = app {
        writes(VIEWER, "job_1")
        val theirs = assertNotNull(read(VIEWER, "job_1"))
        assertNull(audit.reserveMcpCall(ADA, "job_1", 10))
        assertFalse(audit.putMcpCall(ADA, "job_1", 1, buildJsonObject { put("tool", ADA) }))
        assertEquals(HttpStatusCode.OK, finish(ADA, "job_1"))
        assertNull(read(ADA, "job_1"))
        assertEquals(theirs, read(VIEWER, "job_1"))
        assertEquals(setOf("$VIEWER#job_1"), itemKeys().toSet())
    }

    /** A repository that finds [customerId]'s job deleted when it comes to update the row. */
    private fun deletedMidway(customerId: String, jobId: String): CodingAuditRepository {
        var deleted = false
        return CodingAuditRepository(Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { _, method, args ->
            if (args?.firstOrNull() is UpdateItemRequest && !deleted) {
                deleted = true
                runBlocking { audit.deleteJob(customerId, jobId) }
            }
            try { method.invoke(ddb, *args.orEmpty()) } catch (e: InvocationTargetException) { throw e.targetException }
        } as DynamoDbClient, logger, { id, askedBy -> conversations.getConversationById(id, askedBy)?.customerId })
    }

    @Test
    fun `a job deleted while something of it is written stays the account's own`() = app {
        unmarked("job_1", mapOf("runnerId" to s(MAC_1)))
        val adas = read(ADA, "job_1")
        val writes: List<suspend (CodingAuditRepository) -> Unit> = listOf(
            { it.putLocalEvents(VIEWER, "job_1", listOf(event(1, VIEWER))) },
            { it.recordEnd(VIEWER, "job_1", "finished", result = buildJsonObject { put("diff", "+ $VIEWER") }) },
            { it.reserveMcpCall(VIEWER, "job_1", 10) },
        )
        for ((i, write) in writes.withIndex()) {
            assertTrue(audit.putLocalJob(VIEWER, buildJsonObject { put("jobId", "job_1"); put("status", "running") }))
            write(deletedMidway(VIEWER, "job_1"))
            assertTrue(ADA !in read(VIEWER, "job_1").toString(), "write $i")
            audit.deleteAll(VIEWER)
            assertEquals(adas, read(ADA, "job_1"), "write $i")
            assertEquals(setOf("job_1"), itemKeys().toSet(), "write $i")
        }
    }

    /** A repository that finds [customerId]'s job deleted and pushed again when it comes to store something under it. */
    private fun pushedAgainMidway(customerId: String, jobId: String): CodingAuditRepository {
        var again = false
        return CodingAuditRepository(Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { _, method, args ->
            if (args?.firstOrNull() is TransactWriteItemsRequest && !again) {
                again = true
                runBlocking {
                    audit.deleteJob(customerId, jobId)
                    audit.putLocalJob(customerId, buildJsonObject { put("jobId", jobId) })
                }
            }
            try { method.invoke(ddb, *args.orEmpty()) } catch (e: InvocationTargetException) { throw e.targetException }
        } as DynamoDbClient, logger, { _, _ -> null })
    }

    @Test
    fun `a job without the mark that is pushed again while something of it is stored keeps nothing by its bare id`() = app {
        unmarked("job_1", mapOf("runnerId" to s(MAC_1)))
        assertFalse(pushedAgainMidway(ADA, "job_1").putMcpCall(ADA, "job_1", 2, buildJsonObject { put("tool", ADA) }))
        assertEquals(emptyList(), itemKeys())
    }

    @Test
    fun `a push that stopped midway goes on when it's sent again`() = app {
        val push = pushed("job_1", ADA, "finished", 1..3)
        val record = push.getValue("jobs").jsonArray.single().jsonObject.getValue("record") as JsonObject
        assertTrue(audit.putLocalJob(ADA, record))
        writes(VIEWER, "job_1")
        assertEquals(emptyList(), sync.push(ADA, push).rejected)
        assertEquals(listOf("$ADA 1", "$ADA 2", "$ADA 3"), read(ADA, "job_1")?.events)

        // The events were stored, the count of them wasn't.
        ddb.updateItem {
            it.tableName(CODING_JOBS_TABLE).key(mapOf("customerId" to s(ADA), "jobId" to s("job_1")))
                .updateExpression("SET lastSeq = :l").expressionAttributeValues(mapOf(":l" to n(0)))
        }
        assertEquals(emptyList(), sync.push(ADA, pushed("job_1", ADA, "finished", 1..4)).rejected)
        assertEquals((1..4).map { "$ADA $it" }, read(ADA, "job_1")?.events)
    }

    @Test
    fun `an account's own push and claim by one id make one record, the first one`() = app {
        claim("job_claimed")
        sendEvent(ADA, "job_claimed", 1)
        assertEquals(listOf("job_claimed"), sync.push(ADA, pushed("job_claimed", "again", "finished", 1..2, "+ again")).rejected.map { it.id })
        finish(ADA, "job_claimed")
        assertEquals(Read(ADA, listOf("$ADA 1"), emptyList(), "+ $ADA"), read(ADA, "job_claimed"))

        assertEquals(emptyList(), sync.push(ADA, pushed("job_pushed", "first", "running", 1..2)).rejected)
        claim("job_pushed")
        assertEquals(HttpStatusCode.OK, sendEvent(ADA, "job_pushed", 2))
        assertEquals(HttpStatusCode.OK, sendEvent(ADA, "job_pushed", 3))
        finish(ADA, "job_pushed")
        assertEquals(Read("first", listOf("first 1", "first 2", "$ADA 3"), emptyList(), "+ $ADA"), read(ADA, "job_pushed"))
    }

    @Test
    fun `a job's deletion takes everything of it and nothing of another account's`() = app {
        val deletions: List<suspend (String) -> Unit> = listOf(
            { audit.deleteJob(it, "job_1") }, { audit.deleteJobsOfRun(it, run) }, { audit.deleteAll(it) },
        )
        for (delete in deletions) for ((first, second) in listOf(ADA to VIEWER, VIEWER to ADA)) {
            claim("job_1")
            sendEvent(ADA, "job_1", 1)
            call(ADA, "job_1")
            finish(ADA, "job_1")
            writes(VIEWER, "job_1")
            val left = assertNotNull(read(second, "job_1"))

            delete(first)
            assertNull(read(first, "job_1"))
            assertEquals(left, read(second, "job_1"))
            delete(second)
            assertEquals(emptyList(), itemKeys())
            assertEquals(emptyList(), jobRows())
        }
    }

    @Test
    fun `a conversation's deletion takes every account's jobs in it, whichever comes first`() = app {
        for (viewersFirst in listOf(true, false)) {
            suspend fun viewers() {
                assertTrue(audit.putLocalJob(VIEWER, Json.parseToJsonElement("""{"jobId":"job_1","conversationId":"$chat","prompt":"$VIEWER"}""") as JsonObject))
                writes(VIEWER, "job_1")
            }
            if (viewersFirst) viewers()
            claim("job_1")
            sendEvent(ADA, "job_1", 1)
            finish(ADA, "job_1")
            if (!viewersFirst) viewers()
            writes(STRANGER, "job_1")
            val strangers = assertNotNull(read(STRANGER, "job_1"))

            assertEquals(2, audit.deleteJobsOfConversation(chat))
            assertEquals(listOf(STRANGER), jobRows())
            assertEquals(strangers, read(STRANGER, "job_1"))
            audit.deleteAll(STRANGER)
            assertEquals(emptyList(), itemKeys())
        }
    }

    private companion object {
        const val ADA = "CU-ada"
        const val VIEWER = "CU-viewer"
        const val STRANGER = "CU-stranger"
        const val MAC_1 = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
        const val MAC_2 = "8a2d3e4f-5b6c-4d7e-9f0a-1b2c3d4e5f6a"
    }
}
