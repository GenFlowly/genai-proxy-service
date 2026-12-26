package com.genflowly.contract

import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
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
    private val unreachable = "vectors_unreachable: test"

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(PURGE_JOBS_TABLE)
    }

    private fun warnings(): Set<String> = ddb.getItem {
        it.tableName(PURGE_JOBS_TABLE).key(mapOf("jobKey" to AttributeValue.builder().s(job.jobKey).build()))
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

        assertFalse(jobs.waiveVectors(job.jobKey, unreachable, "ADMIN-1", "cluster deleted", Instant.now()))
        jobs.addWarningOnce(job, unreachable)
        assertTrue(jobs.waiveVectors(job.jobKey, unreachable, "ADMIN-1", "cluster deleted", Instant.now()))
        assertFalse(jobs.waiveVectors(job.jobKey, unreachable, "ADMIN-1", "again", Instant.now()))
        assertTrue(jobs.get(job.type, job.customerId)!!.vectorsWaived)

        jobs.complete(job, Instant.now())
        assertFalse(jobs.waiveVectors(job.jobKey, unreachable, "ADMIN-1", "done already", Instant.now()))
    }

    @Test
    fun `a job that is gone takes no warning`() = runTest {
        assertFalse(jobs.addWarningOnce(job, unreachable))
    }
}
