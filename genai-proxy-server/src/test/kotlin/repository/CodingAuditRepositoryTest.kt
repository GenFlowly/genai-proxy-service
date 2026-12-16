package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CODING_JOBS_CONVERSATION_INDEX
import com.genflowly.DynamoDBConstants.CODING_JOBS_RUN_INDEX
import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import mu.KotlinLogging
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.BeforeEach
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeDefinition
import software.amazon.awssdk.services.dynamodb.model.BillingMode
import software.amazon.awssdk.services.dynamodb.model.GlobalSecondaryIndex
import software.amazon.awssdk.services.dynamodb.model.KeySchemaElement
import software.amazon.awssdk.services.dynamodb.model.KeyType
import software.amazon.awssdk.services.dynamodb.model.Projection
import software.amazon.awssdk.services.dynamodb.model.ProjectionType
import software.amazon.awssdk.services.dynamodb.model.ResourceNotFoundException
import software.amazon.awssdk.services.dynamodb.model.ScalarAttributeType
import java.net.URI
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The coding audit record (CodingJobs + CodingJobEvents) against DynamoDB Local, with the CDK
 * tables' keys and indexes. Runs when DYNAMODB_LOCAL_ENDPOINT is set, else skips:
 *   docker run -d -p 127.0.0.1:8000:8000 amazon/dynamodb-local
 */
class CodingAuditRepositoryTest {

    private val endpoint: String? = System.getenv("DYNAMODB_LOCAL_ENDPOINT")
    private lateinit var client: DynamoDbClient
    private lateinit var audit: CodingAuditRepository
    private var clock = Instant.parse("2026-12-12T10:00:00Z")

    @BeforeEach
    fun setUp() {
        assumeTrue(!endpoint.isNullOrBlank(), "DYNAMODB_LOCAL_ENDPOINT is not set")
        client = DynamoDbClient.builder()
            .endpointOverride(URI(endpoint!!))
            .region(Region.US_EAST_1)
            .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("local", "local")))
            .build()
        for (table in listOf(CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE)) {
            try {
                client.deleteTable { it.tableName(table) }
            } catch (_: ResourceNotFoundException) {
            }
        }
        fun attr(name: String) = AttributeDefinition.builder().attributeName(name).attributeType(ScalarAttributeType.S).build()
        fun key(name: String, type: KeyType) = KeySchemaElement.builder().attributeName(name).keyType(type).build()
        fun index(name: String, pk: String) = GlobalSecondaryIndex.builder().indexName(name).keySchema(key(pk, KeyType.HASH))
            .projection(Projection.builder().projectionType(ProjectionType.KEYS_ONLY).build()).build()
        client.createTable { t ->
            t.tableName(CODING_JOBS_TABLE).billingMode(BillingMode.PAY_PER_REQUEST)
                .attributeDefinitions(attr("customerId"), attr("jobId"), attr("runId"), attr("conversationId"))
                .keySchema(key("customerId", KeyType.HASH), key("jobId", KeyType.RANGE))
                .globalSecondaryIndexes(index(CODING_JOBS_RUN_INDEX, "runId"), index(CODING_JOBS_CONVERSATION_INDEX, "conversationId"))
        }
        client.createTable { t ->
            t.tableName(CODING_JOB_EVENTS_TABLE).billingMode(BillingMode.PAY_PER_REQUEST)
                .attributeDefinitions(attr("jobId"), attr("itemKey"))
                .keySchema(key("jobId", KeyType.HASH), key("itemKey", KeyType.RANGE))
        }
        audit = CodingAuditRepository(client, KotlinLogging.logger {}) { clock }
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
        val page = audit.events("job_1")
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

        assertEquals(0, audit.events("job_1").events.size)
        assertEquals(0, audit.events("job_unknown").events.size)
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
            val page = audit.events("job_1", after, 500)
            seen.addAll(page.events.map { Json.parseToJsonElement(it).jsonObject["seq"].toString().toInt() })
            after = page.nextAfter ?: break
            pages++
        } while (true)
        assertEquals((1..1205).toList(), seen)
        assertEquals(2, pages)
    }

    @Test
    fun `a diff is cut into chunks under the item limit and reads back byte for byte`() = runTest {
        val kib = 1024
        assertEquals(1, audit.putDiff("job_a", "a".repeat(399 * kib)))
        assertEquals(2, audit.putDiff("job_b", "b".repeat(401 * kib)))
        val big = buildString {
            var i = 0
            var bytes = 0
            while (bytes < 2 * 1024 * kib) {
                val line = "+line ${i++} é ✓ 😀\n"
                append(line)
                bytes += line.toByteArray(Charsets.UTF_8).size
            }
        }
        val chunks = audit.putDiff("job_c", big)
        assertEquals(6, chunks)
        assertEquals(big, audit.diff("job_c"))
        assertEquals("a".repeat(399 * kib), audit.diff("job_a"))
        assertEquals("", audit.diff("job_none"))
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
        assertEquals("-old\n+new\n", audit.diff("job_f"))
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
        audit.putMcpCall("job_1", 1, buildJsonObject { put("call", 1); put("status", "calling") })
        audit.putMcpCall("job_1", 2, buildJsonObject { put("call", 2); put("status", "refused") })
        audit.putMcpCall("job_1", 1, buildJsonObject { put("call", 1); put("status", "used"); put("excerpt", "found it") })
        assertEquals(
            listOf("""{"call":1,"status":"used","excerpt":"found it"}""", """{"call":2,"status":"refused"}"""),
            audit.mcpCalls("job_1"),
        )
        assertEquals(0, audit.events("job_1").events.size)
        audit.deleteJob("CU1", "job_1")
        assertEquals(emptyList(), audit.mcpCalls("job_1"))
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
            audit.putDiff(id, "d".repeat(500 * 1024))
        }

        assertEquals(2, audit.deleteJobsOfConversation("C1"))
        for ((owner, id) in listOf("CU1" to "job_chat", "CU2" to "job_editor")) {
            assertNull(audit.getJob(owner, id))
            assertEquals(0, audit.events(id).events.size)
            assertEquals("", audit.diff(id))
        }
        assertEquals(0, audit.deleteJobsOfConversation("C1"))

        assertEquals(0, audit.deleteJobsOfRun("CU2", "run_try"))
        assertEquals(1, audit.deleteJobsOfRun("CU1", "run_try"))
        assertNull(audit.getJob("CU1", "job_try"))
        assertEquals(0, audit.events("job_try").events.size)

        assertEquals(1, audit.deleteAll("CU1"))
        assertNull(audit.getJob("CU1", "job_other"))
        assertEquals(0, audit.events("job_other").events.size)
        assertNotNull(audit.getJob("CU2", "job_theirs"))
        assertEquals(30, audit.events("job_theirs").events.size)
    }
}
