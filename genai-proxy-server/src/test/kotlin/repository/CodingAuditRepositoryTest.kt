package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CODING_JOBS_CONVERSATION_INDEX
import com.genflowly.DynamoDBConstants.CODING_JOBS_RUN_INDEX
import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.repository.CodingAuditRepository.Companion.DIFF_CHUNK_BYTES
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.InternalServerErrorException
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The coding audit record (CodingJobs + CodingJobEvents) against DynamoDB Local, with the CDK
 * tables' keys and indexes ([DynamoDbLocal]).
 */
@Tag("contract")
class CodingAuditRepositoryTest {

    private val client: DynamoDbClient = DynamoDbLocal.client
    private lateinit var audit: CodingAuditRepository
    private var clock = Instant.parse("2026-12-12T10:00:00Z")

    @BeforeEach
    fun setUp() {
        DynamoDbLocal.recreate(CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE, CONVERSATION_TABLE)
        val owners = mapOf("C1" to "CU1", "C2" to "CU1", "C3" to "CU3")
        owners.forEach { (conversation, owner) ->
            client.putItem { it.tableName(CONVERSATION_TABLE).item(mapOf("customerId" to AttributeValue.fromS(owner), "conversationId" to AttributeValue.fromS(conversation))) }
        }
        audit = CodingAuditRepository(client, KotlinLogging.logger {}, { id, _ -> owners[id] }) { clock }
    }

    private fun job(jobId: String, runId: String = "run_1", conversationId: String? = "C1") = Json.parseToJsonElement(
        """{"jobId":"$jobId","runId":"$runId","nodeId":"N1","status":"running","prompt":"Fix the test",
           "settings":{"agent":"claude-code","model":"haiku","workspace":"website","maxLevel":"edit","timeLimitMinutes":20,
                       "stepName":"Fix it","agentName":"Site fixer"},
           "preferences":{"level":"edit","source":"chat","conversationId":${conversationId?.let { "\"$it\"" } ?: "null"},"projectId":"P1"}}"""
    ).jsonObject

    private fun event(seq: Int, text: String = "event $seq") = buildJsonObject {
        put("seq", seq); put("at", "2026-12-12T10:00:0${seq % 10}Z"); put("type", "message"); put("text", text)
    }

    private suspend fun record(jobId: String, customerId: String = "CU1") = assertNotNull(audit.getJob(customerId, jobId))

    /** How many events, diff chunks and connector calls are stored, by whatever key. */
    private fun items() = client.scanPaginator { it.tableName(CODING_JOB_EVENTS_TABLE).consistentRead(true) }.items().count()

    private fun field(record: CodingJobRecord?, key: String) = record?.fields?.get(key)?.let { it.s() ?: it.n() ?: it.bool()?.toString() }

    @Test
    fun `the claim writes the job once with what the step asked for`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_1"))
        clock = clock.plusSeconds(5)
        audit.recordClaim("CU1", "r1", job("job_1"))
        val record = audit.getJob("CU1", "job_1")
        assertEquals("running", field(record, "status"))
        assertEquals("2026-12-12T10:00:00Z", field(record, "claimedAt"))
        assertEquals("run_1", field(record, "runId"))
        assertEquals("C1", field(record, "conversationId"))
        assertEquals("website", field(record, "workspace"))
        assertEquals("Fix the test", field(record, "prompt"))
        assertEquals("20", field(record, "timeLimitMinutes"))
        assertEquals("edit", field(record, "resolvedLevel"))
    }

    @Test
    fun `the start adds the local folder, CLI version, level and approval, from the runner that took the job only`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_1"))
        val start = Json.parseToJsonElement(
            """{"folder":"/Users/a/site","agentVersion":"2.1.309","model":"haiku","level":"edit","approval":{"source":"dialog","remember":"chat"}}"""
        ).jsonObject
        assertFalse(audit.recordStart("CU1", "another-runner", "job_1", start))
        assertTrue(audit.recordStart("CU1", "r1", "job_1", start))
        val record = audit.getJob("CU1", "job_1")
        assertEquals("/Users/a/site", field(record, "folder"))
        assertEquals("2.1.309", field(record, "agentVersion"))
        assertEquals("edit", field(record, "level"))
        assertEquals("""{"source":"dialog","remember":"chat"}""", field(record, "approval"))
        assertNotNull(field(record, "startedAt"))
    }

    @Test
    fun `a retried batch stores each event once`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_1"))
        assertEquals(3, audit.putEvents("CU1", "r1", "job_1", (1..3).map { event(it) }))
        assertEquals(1, audit.putEvents("CU1", "r1", "job_1", (2..4).map { event(it, "resent $it") }))
        val page = audit.events(record("job_1"))
        assertEquals(listOf(1, 2, 3, 4), page.events.map { Json.parseToJsonElement(it).jsonObject["seq"].toString().toInt() })
        assertEquals("event 2", Json.parseToJsonElement(page.events[1]).jsonObject["text"]!!.toString().trim('"'))
        assertNull(page.nextAfter)
    }

    @Test
    fun `events for another account's job, another runner's, or no job at all are not kept`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_1"))

        assertNull(audit.putEvents("CU2", "r1", "job_1", (1..3).map { event(it, "forged $it") }))
        assertNull(audit.putEvents("CU1", "r2", "job_1", (1..3).map { event(it, "forged $it") }))
        assertNull(audit.putEvents("CU1", "r1", "job_unknown", (1..3).map { event(it) }))

        assertEquals(0, items())
        assertEquals(2, audit.putEvents("CU1", "r1", "job_1", (1..2).map { event(it) }))
    }

    @Test
    fun `events read back in sequence order across many pages`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_1"))
        audit.putEvents("CU1", "r1", "job_1", (1..1205).shuffled().map { event(it, "x".repeat(300)) })
        val seen = mutableListOf<Int>()
        var after = 0
        var pages = 0
        do {
            val page = audit.events(record("job_1"), after, 500)
            seen.addAll(page.events.map { Json.parseToJsonElement(it).jsonObject["seq"].toString().toInt() })
            after = page.nextAfter ?: break
            pages++
        } while (true)
        assertEquals((1..1205).toList(), seen)
        assertEquals(2, pages)
    }

    @Test
    fun `another account can't delete a job by its id`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_1"))
        audit.putEvents("CU1", "r1", "job_1", listOf(event(1)))
        assertFalse(audit.deleteJob("CU2", "job_1"))
        assertEquals(1, audit.events(record("job_1")).events.size)
        assertTrue(audit.deleteJob("CU1", "job_1"))
        assertEquals(0, items())
    }

    @Test
    fun `a batch that is partly there already stores the rest, and a number it holds twice once`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_1"))
        assertEquals(3, audit.putEvents("CU1", "r1", "job_1", listOf(event(2), event(120), event(300))))
        assertEquals(297, audit.putEvents("CU1", "r1", "job_1", (1..300).map { event(it, "resent $it") } + event(7, "twice")))
        val kept = audit.events(record("job_1")).events.map { Json.parseToJsonElement(it).jsonObject.getValue("text").jsonPrimitive.content }
        assertEquals((1..300).map { if (it in setOf(2, 120, 300)) "event $it" else "resent $it" }, kept)
        assertEquals(0, audit.putEvents("CU1", "r1", "job_1", emptyList()))
    }

    @Test
    fun `a diff is cut into chunks under the item limit and reads back byte for byte`() = runTest {
        val kib = 1024
        suspend fun chunks(jobId: String, diff: String): String? {
            audit.recordClaim("CU1", "r1", job(jobId))
            audit.recordEnd("CU1", jobId, "finished", result = buildJsonObject { put("diff", diff) })
            return field(record(jobId), "diffChunks")
        }
        assertEquals("1", chunks("job_a", "a".repeat(399 * kib)))
        assertEquals("2", chunks("job_b", "b".repeat(401 * kib)))
        val big = buildString {
            var i = 0
            var bytes = 0
            while (bytes < 2 * 1024 * kib) {
                val line = "+line ${i++} é ✓ 😀\n"
                append(line)
                bytes += line.toByteArray(Charsets.UTF_8).size
            }
        }
        assertEquals("6", chunks("job_c", big))
        assertEquals(big, audit.diff(record("job_c")))
        assertEquals("a".repeat(399 * kib), audit.diff(record("job_a")))
        assertEquals("0", chunks("job_none", ""))
        assertEquals("", audit.diff(record("job_none")))
    }

    /** A repository whose write number [failing] fails. */
    private fun failingAt(failing: Int): CodingAuditRepository {
        var writes = 0
        return CodingAuditRepository(Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { _, method, args ->
            if (args?.firstOrNull().let { it is TransactWriteItemsRequest || it is UpdateItemRequest } && ++writes == failing) {
                throw InternalServerErrorException.builder().message("DynamoDB is down").build()
            }
            try { method.invoke(client, *args.orEmpty()) } catch (e: InvocationTargetException) { throw e.targetException }
        } as DynamoDbClient, KotlinLogging.logger {}, { _, _ -> null })
    }

    @Test
    fun `a Mac's diff is stored whole, once, wherever storing it failed before`() = runTest {
        val diff = "a".repeat(DIFF_CHUNK_BYTES) + "b".repeat(2048)
        for (failing in 1..3) {
            val id = "job_$failing"
            audit.putLocalJob("CU1", buildJsonObject { put("jobId", id); put("status", "finished") })
            assertFailsWith<InternalServerErrorException> { failingAt(failing).putLocalDiff("CU1", id, listOf(diff)) }
            assertNull(field(record(id), "diffChunks"))
            assertTrue(audit.putLocalDiff("CU1", id, listOf(diff.take(9), diff.drop(9))), "after write $failing failed")
            assertFalse(audit.putLocalDiff("CU1", id, listOf("another")))
            assertEquals(listOf("2", "${diff.length}"), listOf("diffChunks", "diffBytes").map { field(record(id), it) })
            assertEquals(diff, audit.diff(record(id)))
        }
    }

    @Test
    fun `the end completes the job, finished with its result and diff, failed with its code, or stopped`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_f"))
        audit.recordClaim("CU1", "r1", job("job_x"))
        audit.recordClaim("CU1", "r1", job("job_s"))
        clock = clock.plusSeconds(60)
        val result = Json.parseToJsonElement(
            """{"finalAnswer":"Changed it.","exitStatus":0,"filesChanged":[{"path":"a.ts","added":1,"removed":1}],
               "diff":"-old\n+new\n","diffTruncated":false,"usage":{"inputTokens":10,"outputTokens":5},
               "git":{"repo":true,"branch":"main","commitBefore":"abc","commitAfter":"abc","dirtyBefore":false,"dirtyAfter":true}}"""
        ).jsonObject
        audit.recordEnd("CU1", "job_f", "finished", result = result)
        audit.recordEnd("CU1", "job_x", "failed", code = "CODING_AGENT_NOT_APPROVED", params = JsonObject(emptyMap()))
        audit.recordEnd("CU1", "job_s", "stopped")

        val finished = audit.getJob("CU1", "job_f")
        assertEquals("finished", field(finished, "status"))
        assertEquals("2026-12-12T10:01:00Z", field(finished, "endedAt"))
        assertEquals("Changed it.", field(finished, "finalAnswer"))
        assertEquals("0", field(finished, "exitStatus"))
        assertEquals("1", field(finished, "diffChunks"))
        assertTrue(field(finished, "git")!!.contains("\"commitBefore\":\"abc\""))
        assertEquals("-old\n+new\n", audit.diff(record("job_f")))
        assertEquals("CODING_AGENT_NOT_APPROVED", field(audit.getJob("CU1", "job_x"), "errorCode"))
        assertEquals("stopped", field(audit.getJob("CU1", "job_s"), "status"))

        // An ended job stays as it ended: a late stop doesn't overwrite a finish.
        audit.recordEnd("CU1", "job_f", "stopped")
        assertEquals("finished", field(audit.getJob("CU1", "job_f"), "status"))
    }

    @Test
    fun `connector calls are numbered up to the cap, kept as they stand, and read back in order`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_1"))
        val numbers = (1..4).map { audit.reserveMcpCall("CU1", "job_1", max = 3) }
        assertEquals(listOf(1, 2, 3, null), numbers)
        assertEquals("3", field(audit.getJob("CU1", "job_1"), "mcpCalls"))
        assertTrue(audit.putMcpCall("CU1", "job_1", 1, buildJsonObject { put("call", 1); put("status", "calling") }))
        assertTrue(audit.putMcpCall("CU1", "job_1", 2, buildJsonObject { put("call", 2); put("status", "refused") }))
        assertTrue(audit.putMcpCall("CU1", "job_1", 1, buildJsonObject { put("call", 1); put("status", "used"); put("excerpt", "found it") }))
        assertFalse(audit.putMcpCall("CU2", "job_1", 1, buildJsonObject { put("call", 1); put("status", "forged") }))
        assertNull(audit.reserveMcpCall("CU2", "job_1", max = 3))
        assertEquals(
            listOf("""{"call":1,"status":"used","excerpt":"found it"}""", """{"call":2,"status":"refused"}"""),
            audit.mcpCalls(record("job_1")),
        )
        assertEquals(0, audit.events(record("job_1")).events.size)
        audit.deleteJob("CU1", "job_1")
        assertEquals(0, items())
    }

    @Test
    fun `two calls at once can't both take the last one`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_1"))
        val numbers = kotlinx.coroutines.coroutineScope {
            (1..10).map { async(kotlinx.coroutines.Dispatchers.IO) { audit.reserveMcpCall("CU1", "job_1", max = 5) } }.awaitAll()
        }
        assertEquals(listOf(1, 2, 3, 4, 5), numbers.filterNotNull().sorted())
        assertEquals(5, numbers.count { it == null })
    }

    @Test
    fun `what a refused push stored is taken back from the customer's own job only`() = runTest {
        val record = Json.parseToJsonElement("""{"jobId":"job_1","status":"running"}""").jsonObject
        audit.putLocalJob("CU1", record)
        audit.putLocalEvents("CU1", "job_1", listOf(event(1)))
        val before = assertNotNull(audit.getJob("CU1", "job_1"))
        assertEquals(LocalEventsResult.Stored(listOf(2, 3)), audit.putLocalEvents("CU1", "job_1", listOf(event(1), event(2), event(3))))

        // Another account's job of the same id: its own row and event go, none of the first account's.
        audit.putLocalJob("CU2", record)
        audit.putLocalEvents("CU2", "job_1", listOf(event(1)))
        audit.takeBackLocal("CU2", "job_1", listOf(1), before = null)
        assertNull(audit.getJob("CU2", "job_1"))
        assertEquals(3, items())
        assertEquals("3", field(audit.getJob("CU1", "job_1"), "lastSeq"))

        audit.takeBackLocal("CU1", "job_1", listOf(2, 3), before)
        assertEquals("1", field(audit.getJob("CU1", "job_1"), "lastSeq"))
        assertEquals(1, audit.events(record("job_1")).events.size)

        audit.deleteJob("CU1", "job_1")
        audit.takeBackLocal("CU1", "job_1", listOf(1), before)
        assertNull(audit.getJob("CU1", "job_1"), "a job deleted meanwhile stays gone")
    }

    @Test
    fun `a Mac's record sets none of the fields the server sets itself`() = runTest {
        val own = listOf("deletedAt", "mcpCalls", "diffBytes", "diffChunks", "lastSeq", "source", "ownItems", "customerId")
        for ((i, value) in listOf(JsonPrimitive("2026-12-01T00:00:00Z"), JsonPrimitive(7), buildJsonObject { put("at", "now") }).withIndex()) {
            val id = "job_$i"
            assertTrue(audit.putLocalJob("CU1", JsonObject(own.associateWith { value } + ("jobId" to JsonPrimitive(id)) + ("title" to JsonPrimitive("mine")))))
            val stored = assertNotNull(audit.getJob("CU1", id))
            assertEquals("mine", field(stored, "title"))
            assertEquals(setOf("lastSeq", "source", "ownItems", "customerId"), own.filter { it in stored.fields }.toSet())
            assertEquals(listOf("0", "mac", "CU1"), listOf("lastSeq", "source", "customerId").map { field(stored, it) })
            assertEquals(LocalEventsResult.Stored(listOf(1)), audit.putLocalEvents("CU1", id, listOf(event(1))), "the job is open")
        }
    }

    @Test
    fun `another account finds nothing`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_1"))
        assertNotNull(audit.getJob("CU1", "job_1"))
        assertNull(audit.getJob("CU2", "job_1"))
    }

    @Test
    fun `deleting a conversation, a run or the account deletes every item of its jobs`() = runTest {
        audit.recordClaim("CU1", "r1", job("job_chat", runId = "run_chat", conversationId = "C1"))
        audit.recordClaim("CU1", "r1", job("job_try", runId = "run_try", conversationId = null))
        audit.recordClaim("CU1", "r1", job("job_other", runId = "run_other", conversationId = "C2"))
        // CU2 can edit CU1's chat C1, shared with them, and ran a job in it on their own Mac.
        audit.recordClaim("CU2", "r2", job("job_editor", runId = "run_editor", conversationId = "C1"))
        audit.recordClaim("CU2", "r2", job("job_theirs", runId = "run_theirs", conversationId = "C3"))
        for ((owner, runner, id) in listOf(
            Triple("CU1", "r1", "job_chat"), Triple("CU1", "r1", "job_try"), Triple("CU1", "r1", "job_other"),
            Triple("CU2", "r2", "job_editor"), Triple("CU2", "r2", "job_theirs"),
        )) {
            audit.putEvents(owner, runner, id, (1..30).map { event(it) })
            audit.recordEnd(owner, id, "finished", result = buildJsonObject { put("diff", "d".repeat(500 * 1024)) })
        }
        assertEquals(5 * 32, items())

        assertEquals(2, audit.deleteJobsOfConversation("C1"))
        for ((owner, id) in listOf("CU1" to "job_chat", "CU2" to "job_editor")) {
            assertNull(audit.getJob(owner, id))
        }
        assertEquals(3 * 32, items())
        assertEquals(0, audit.deleteJobsOfConversation("C1"))

        assertEquals(0, audit.deleteJobsOfRun("CU2", "run_try"))
        assertEquals(1, audit.deleteJobsOfRun("CU1", "run_try"))
        assertNull(audit.getJob("CU1", "job_try"))
        assertEquals(2 * 32, items())

        assertEquals(1, audit.deleteAll("CU1"))
        assertNull(audit.getJob("CU1", "job_other"))
        assertEquals(32, items())
        assertEquals(30, audit.events(record("job_theirs", "CU2")).events.size)
    }
}
