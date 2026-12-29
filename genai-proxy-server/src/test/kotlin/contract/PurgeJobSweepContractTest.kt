package com.genflowly.contract

import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.di.AppScope
import com.genflowly.repository.CacheVersionRepository.Resource
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.SyncChangeRepository
import com.genflowly.service.CacheVersionService
import com.genflowly.service.ItemReaders
import com.genflowly.service.PurgeJobHandler
import com.genflowly.service.PurgeJobRunner
import com.genflowly.service.PurgeJobWorker
import com.genflowly.service.PurgeOutcome
import io.mockk.clearMocks
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.spyk
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Tag

/** One sweep of the deletion jobs, whoever they are of. */
@Tag("contract")
class PurgeJobSweepContractTest {
    private val jobs = spyk(PurgeJobRepository(DynamoDbLocal.client))
    private val start = Instant.parse("2026-11-05T12:00:00Z")
    private var now = start
    private val ran = mutableListOf<String>()

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(PURGE_JOBS_TABLE)

    /** One sweep in which each job takes [seconds]. */
    private suspend fun sweep(seconds: Long) {
        ran.clear()
        val handler = PurgeJobHandler { job -> ran += job.customerId; now = now.plusSeconds(seconds); PurgeOutcome.Done }
        PurgeJobWorker(jobs, PurgeJobRunner(jobs) { now }, mapOf(PurgeJobType.MEMORY to handler), AppScope()) { now }.processDueJobs()
    }

    private suspend fun due(customerId: String, count: Int, from: Instant) = repeat(count) {
        jobs.createIfAbsent(PurgeJob(PurgeJobType.MEMORY, customerId, "MEM#$it", start), dueAt = from.plusMillis(it.toLong()))
    }

    @Test
    fun `an account with many slow jobs doesn't hold up another's`() = runBlocking<Unit> {
        due("CU-many", 60, start.minusSeconds(60))
        due("CU-one", 1, start.minusSeconds(1))

        sweep(seconds = 40)
        assertEquals(listOf("CU-many", "CU-many", "CU-one"), ran)

        sweep(seconds = 0)
        assertEquals(58, ran.size, "quick ones are all done in one sweep")
    }

    @Test
    fun `a job another server took doesn't end the sweep`() = runBlocking<Unit> {
        due("CU-many", 60, start.minusSeconds(60))
        coEvery { jobs.claim(match { it.itemId == "MEM#3" }, any()) } returns null

        sweep(seconds = 0)

        assertEquals(59, ran.size)
    }

    @Test
    fun `whoever an item was taken from reads their list again, the System counter's readers too`() = runBlocking<Unit> {
        val changes = spyk(SyncChangeRepository(DynamoDbLocal.client, mockk(relaxed = true), jobs))
        coEvery { changes.mark(any(), any(), any(), any()) } returns Unit
        coEvery { changes.note(any(), any(), any(), any()) } returns Unit
        val versions = mockk<CacheVersionService>(relaxed = true)
        val readers = ItemReaders(mockk(), versions, changes)
        runCatching { readers.takingAway(listOf("INS-1"), listOf("CU-one", "PUBLIC", SYSTEM_GRAPH_OWNER)) { error("stopped") } }
        clearMocks(versions)

        now = Instant.now().plusSeconds(3_600)
        PurgeJobWorker(jobs, PurgeJobRunner(jobs) { now }, mapOf(PurgeJobType.READERS to readers), AppScope()) { now }.processDueJobs()

        coVerify(exactly = 1) { versions.bumpFor(Resource.INSTRUCTIONS, null, listOf("CU-one")) }
        coVerify(exactly = 1) { versions.bumpFor(Resource.INSTRUCTIONS, null, listOf("PUBLIC")) }
        coVerify(exactly = 1) { changes.note(any(), any(), "INS-1", any()) }
    }
}
