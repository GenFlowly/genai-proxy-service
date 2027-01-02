package com.genflowly.contract

import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobReplacedException
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * F-25 (UA-704) on DynamoDB Local: a deletion job's first vectors_unreachable
 * warning is added once, whichever instance runs it, so support is told
 * once; other warnings don't count, and taking it off makes the next one
 * first again.
 */
@Tag("contract")
class PurgeJobWarningsContractTest {
    private val ddb = DynamoDbLocal.client
    private val jobs = PurgeJobRepository(ddb)
    private val job = PurgeJob(PurgeJobType.ACCOUNT, "CU1", requestedAt = Instant.now())
    private val unreachable = "index_not_done: test"

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(PURGE_JOBS_TABLE)
    }

    private fun warnings(of: PurgeJob = job): Set<String> = ddb.getItem {
        it.tableName(PURGE_JOBS_TABLE).key(mapOf("jobKey" to AttributeValue.builder().s(of.jobKey).build()))
    }.item()["warnings"]?.ss()?.toSet().orEmpty()

    @Test
    fun `the first warning of its kind is added once, and again only after it is taken off`() = runTest {
        jobs.createIfAbsent(job, Instant.now())

        assertTrue(jobs.addWarningOnce(job, unreachable))
        assertFalse(jobs.addWarningOnce(job, unreachable))
        jobs.addWarning(job, "file_versions_kept: test")
        assertFalse(jobs.addWarningOnce(job, unreachable))
        assertEquals(setOf(unreachable, "file_versions_kept: test"), warnings())

        jobs.removeWarning(job, unreachable)
        assertEquals(setOf("file_versions_kept: test"), warnings())
        assertTrue(jobs.addWarningOnce(job, unreachable))
    }

    @Test
    fun `steps read back, and vectors are waived only for a job flagged unreachable, once`() = runTest {
        jobs.createIfAbsent(job, Instant.now())
        jobs.recordStep(job, "files")
        jobs.recordStep(job, "login")
        assertEquals(setOf("files", "login"), jobs.get(job.type, job.customerId)!!.steps)

        assertFalse(jobs.waiveVectors(job.jobKey, listOf(unreachable), "ADMIN-1", "cluster deleted", Instant.now()))
        jobs.addWarningOnce(job, unreachable)
        assertTrue(jobs.waiveVectors(job.jobKey, listOf(unreachable), "ADMIN-1", "cluster deleted", Instant.now()))
        assertFalse(jobs.waiveVectors(job.jobKey, listOf(unreachable), "ADMIN-1", "again", Instant.now()))
        assertTrue(jobs.get(job.type, job.customerId)!!.vectorsWaived)

        jobs.complete(job, Instant.now())
        assertFalse(jobs.waiveVectors(job.jobKey, listOf(unreachable), "ADMIN-1", "done already", Instant.now()))
    }

    @Test
    fun `an attempt at an earlier request changes nothing of the job asked for since`() = runTest {
        val old = PurgeJob(PurgeJobType.MEMORY, "CU1", "MEM#1", Instant.parse("2026-11-05T12:00:00Z"))
        val new = old.copy(requestedAt = old.requestedAt.plusSeconds(60))
        for (first in listOf(old, old.copy(requestedAt = Instant.EPOCH))) {
            setUp()
            jobs.createIfAbsent(first, first.requestedAt)
            // A row stored without its time reads as EPOCH.
            if (first.requestedAt == Instant.EPOCH) ddb.updateItem {
                it.tableName(PURGE_JOBS_TABLE).key(mapOf("jobKey" to AttributeValue.fromS(first.jobKey))).updateExpression("REMOVE requestedAt")
            }
            jobs.recordStep(first, "shown")
            jobs.recordPlaces(first, setOf("C1"), setOf("R1"))
            ddb.transactWriteItems { it.transactItems(PurgeJobRepository.put(new, new.requestedAt)) }
            val asked = jobs.get(old.type, old.customerId, old.itemId)!!
            assertEquals(new.copy(dueAt = "2026-11-05T12:01:00Z", conversationIds = setOf("C1"), runIds = setOf("R1")), asked)

            val at = Instant.now()
            val updates = listOf<suspend () -> Unit>(
                { jobs.complete(first, at) }, { jobs.reschedule(first, at) }, { jobs.recordError(first, "x") }, { jobs.recordStep(first, "history") },
                { jobs.recordStage(first, 2, at) }, { jobs.addWarning(first, "x") }, { jobs.recordPlaces(first, setOf("C2"), emptySet()) },
            )
            updates.forEach { update -> assertFailsWith<PurgeJobReplacedException> { update() } }
            assertFalse(jobs.addWarningOnce(first, unreachable))
            assertEquals(asked, jobs.get(old.type, old.customerId, old.itemId))
            assertEquals(emptySet(), warnings(old))

            jobs.recordStep(asked, "shown")
            jobs.complete(asked, at)
            assertEquals(null, jobs.get(old.type, old.customerId, old.itemId)!!.dueAt)
        }
    }

    private fun expiry(of: PurgeJob): Long? = ddb.getItem {
        it.tableName(PURGE_JOBS_TABLE).key(mapOf("jobKey" to AttributeValue.fromS(of.jobKey)))
    }.item()["expiresAt"]?.n()?.toLong()

    @Test
    fun `a finished job expires, and one that starts again doesn't`() = runTest {
        val at = Instant.parse("2026-11-05T12:00:00Z")
        val memory = PurgeJob(PurgeJobType.MEMORY, "CU1", "MEM#1", at)
        jobs.store(memory, at)
        assertEquals(null, expiry(memory))

        jobs.complete(memory, at)
        assertEquals(at.plus(PurgeJobRepository.KEPT_AFTER_DONE).epochSecond, expiry(memory))

        jobs.store(memory.copy(requestedAt = at.plusSeconds(1)), at)
        assertEquals(null, expiry(memory))

        val chat = PurgeJob(PurgeJobType.CONVERSATION, "CU1", "CONV1", at)
        jobs.createIfAbsent(chat, at)
        jobs.complete(chat, at)
        assertTrue(jobs.createOrRestart(chat.copy(requestedAt = at.plusSeconds(1)), at))
        assertEquals(null, expiry(chat))
    }

    @Test
    fun `the record of an account's deletion and of a waiver stays`() = runTest {
        jobs.createIfAbsent(job, Instant.now())
        jobs.complete(job, Instant.now())
        assertEquals(null, expiry(job))

        val chat = PurgeJob(PurgeJobType.CONVERSATION, "CU1", "CONV1", Instant.now())
        jobs.createIfAbsent(chat, Instant.now())
        jobs.addWarningOnce(chat, unreachable)
        assertTrue(jobs.waiveVectors(chat.jobKey, listOf(unreachable), "CU-admin", "gone", Instant.now()))
        jobs.complete(chat, Instant.now())
        assertEquals(null, expiry(chat), "waived while this attempt ran")
    }

    @Test
    fun `a job that is gone takes no warning`() = runTest {
        assertFalse(jobs.addWarningOnce(job, unreachable))
    }
}
