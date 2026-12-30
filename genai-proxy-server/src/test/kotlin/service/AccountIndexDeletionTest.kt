package com.genflowly.service

import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE
import com.genflowly.di.AppScope
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexEventType
import com.genflowly.providers.Auth0ManagementClient
import com.genflowly.providers.CustomerDocumentsPurger
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.S3Provider
import com.genflowly.providers.SnsNotifier
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.IndexProgressRepository
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.PurgeRepository
import com.genflowly.service.AccountDeletionService.Companion.FINAL_SWEEP_DELAY
import com.genflowly.service.AccountDeletionService.Companion.STAGE_DISCONNECTED
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import java.time.Duration
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest

/** What an account's deletion keeps for the index, for how long, and how it ends. */
class AccountIndexDeletionTest {
    private val start = Instant.parse("2026-12-29T10:00:00.123456789Z")
    private var now = start
    private var job = PurgeJob(PurgeJobType.ACCOUNT, "CU1", sub = "auth0|u1", client = "REACT_APP", requestedAt = start, stage = STAGE_DISCONNECTED, attempts = 1)

    /** What happened, in its order. */
    private val done = mutableListOf<String>()
    private val asked = mutableListOf<IndexEvent>()
    private var row: IndexProgressRepository.Deletion? = null
    private var vectorDbAway = false
    private var loginRefused = false

    private val jobs = mockk<PurgeJobRepository>(relaxed = true) {
        coEvery { recordStep(any(), any()) } answers { job = job.copy(steps = job.steps + secondArg<String>()) }
        coEvery { recordStage(any(), any(), any()) } answers { job = job.copy(stage = secondArg()) }
    }
    private val purge = mockk<PurgeRepository>(relaxed = true) {
        coEvery { ownedConversationIds(any()) } returns emptyList()
        coEvery { holdEmbeddingKeys("CU1") } answers { done += "hold" }
        coEvery { deleteCustomerPartition("CU1", CUSTOMER_API_KEY_TABLE, AI_VENDOR_KEY) } answers { done += "keys"; 1 }
        coEvery { deleteCustomerPartition("CU1", CUSTOMER_VECTOR_DB_CONFIG_TABLE, null) } answers { done += "vector db row"; 1 }
        coEvery { deleteBlocks("CU1") } answers { done += "content"; 0 }
    }
    private val credentials = mockk<CustomerCredentialsRepository> { coEvery { deleteCustomerVectorDBConfig("CU1") } answers { done += "connection"; true } }
    private val support = mockk<SnsNotifier> { coEvery { notifySupport(any(), any()) } answers { done += "support" } }
    private val events = mockk<IndexEvents> { coEvery { request(any()) } answers { asked += firstArg<IndexEvent>(); done += "asked" } }
    private val index = CustomerIndexDeletion(events, mockk { coEvery { deletionOf("CU1") } answers { row } }, jobs, credentials) { now }

    private fun service(index: CustomerIndexDeletion?) = AccountDeletionService(
        jobs, PurgeJobRunner(jobs) { now }, purge, mockk<ConversationRepository>(), mockk<CustomerProfileRepository>(relaxed = true),
        mockk<S3Provider> { every { isConfigured } returns false }, mockk<CustomerDocumentsPurger> { every { isConfigured } returns false },
        mockk<RetrievalServerClient> { coEvery { deleteCustomerVectors("CU1") } answers { if (vectorDbAway) error("away") else 1 } },
        mockk<Auth0ManagementClient> {
            every { isConfigured } returns true
            coEvery { deleteUser(any()) } answers { if (loginRefused) error("refused") else Auth0ManagementClient.DeleteResult.DELETED }
        },
        AppScope(), escalation = PurgeEscalation(jobs, support, Duration.ofDays(7)) { now }, index = index,
    ) { now }
    private val service = service(index)

    private suspend fun attempt(after: Duration = Duration.ZERO): PurgeOutcome { now = now.plus(after); return service.run(job) }
    private suspend fun afterFinalSweep(): Instant {
        attempt()
        return (attempt(FINAL_SWEEP_DELAY) as PurgeOutcome.WaitUntil).at
    }
    private fun finished(at: Instant = asked.last().occurredAt) { row = IndexProgressRepository.Deletion(at, isDone = true) }

    @Test
    fun `the index is asked once the content is gone and again after the final sweep, and what it needs goes last`() = runTest {
        assertEquals(PurgeOutcome.WaitUntil(start.plus(FINAL_SWEEP_DELAY)), attempt())
        assertEquals(listOf("content", "asked"), done.filter { it != "hold" })
        assertEquals(IndexEvent(IndexEventType.DELETE_CUSTOMER, "CU1", occurredAt = Instant.parse("2026-12-29T10:00:00.123456Z")), asked.single())
        finished()

        // Done with the first is not done: what was saved meanwhile is the second one's.
        assertEquals(PurgeOutcome.WaitUntil(now.plus(FINAL_SWEEP_DELAY).plus(Duration.ofMinutes(16))), attempt(FINAL_SWEEP_DELAY))
        assertEquals(2, asked.size)
        assertEquals(IndexEvent.microseconds(now), asked.last().occurredAt)
        assertFalse("keys" in done || "vector db row" in done)

        finished()
        assertEquals(PurgeOutcome.Done, attempt(Duration.ofMinutes(16)))
        assertEquals(listOf("keys", "vector db row"), done.takeLast(2))
        assertEquals(2, done.count { it == "content" }, "the final sweep runs once")
    }

    @Test
    fun `the keys are held before the account is told of as gone, and nothing brings them back`() = runTest {
        job = job.copy(stage = 0)
        attempt()
        assertEquals("hold", done.first())
        assertTrue(done.indexOf("hold") < done.indexOf("content"))
    }

    @Test
    fun `an open deletion is asked for again once a day, as the same one`() = runTest {
        afterFinalSweep()
        val second = asked.last()
        repeat(3) { attempt(Duration.ofHours(6)) }
        assertEquals(listOf(second, second), asked.drop(1), "13:45 to 04:15: one new day")
        assertFalse(done.count { it == "content" } > 2)
        attempt(Duration.ofDays(1))
        assertEquals(4, asked.size)
        assertEquals(second, asked.last())
    }

    @Test
    fun `a missing row, an open one and an older one are no end, a later one is`() = runTest {
        afterFinalSweep()
        val at = asked.last().occurredAt
        for (other in listOf(null, IndexProgressRepository.Deletion(at, false), IndexProgressRepository.Deletion(at.minusMillis(1), true))) {
            row = other
            assertTrue(attempt(Duration.ofMinutes(1)) is PurgeOutcome.WaitUntil)
        }
        finished(at.plusSeconds(1))
        assertEquals(PurgeOutcome.Done, attempt())
    }

    @Test
    fun `the keys go within a day even when the index isn't done, and the vector database's row stays`() = runTest {
        var at = afterFinalSweep()
        var lastWait = Duration.ZERO
        while ("keys" !in done) {
            lastWait = Duration.between(now, at)
            now = at
            when (val outcome = attempt()) { is PurgeOutcome.WaitUntil -> at = outcome.at; PurgeOutcome.Done -> error("done") }
            assertTrue(lastWait <= Duration.ofHours(6))
        }
        assertTrue(now <= start.plus(Duration.ofHours(18)))
        assertFalse("vector db row" in done)
        assertTrue(CustomerIndexDeletion.KEYS_FOR.plusSeconds(PurgeJobRunner.retryDelaySeconds(99)) <= Duration.ofDays(1))
    }

    @Test
    fun `an unreachable vector database holds up neither the index nor the keys' end`() = runTest {
        vectorDbAway = true
        assertTrue(runCatching { attempt() }.isFailure)
        assertEquals(1, asked.size)
        assertTrue(runCatching { attempt(Duration.ofHours(18)) }.isFailure)
        assertTrue("keys" in done)
        assertFalse("vector db row" in done)
        assertEquals(2, asked.size, "a new day")
    }

    @Test
    fun `a login that can't be deleted holds up only itself`() = runTest {
        loginRefused = true
        assertTrue(runCatching { attempt() }.isFailure)
        assertTrue(runCatching { attempt(FINAL_SWEEP_DELAY) }.isFailure)
        finished()
        assertTrue(runCatching { attempt(Duration.ofHours(1)) }.isFailure)
        assertEquals(listOf("keys", "vector db row"), done.takeLast(2))
        loginRefused = false
        assertEquals(PurgeOutcome.Done, attempt(Duration.ofHours(1)))
        assertEquals(2, asked.size)
    }

    @Test
    fun `support hears of an index that isn't done after a week, and a waiver takes the connection away`() = runTest {
        coEvery { jobs.addWarningOnce(any(), PurgeEscalation.INDEX_NOT_DONE) } returnsMany listOf(true, false)
        afterFinalSweep()
        assertFalse("support" in done)
        attempt(Duration.ofDays(7))
        attempt(Duration.ofHours(6))
        assertEquals(1, done.count { it == "support" })

        job = job.copy(vectorsWaived = true)
        attempt()
        attempt(Duration.ofDays(1))
        assertEquals(1, done.count { it == "connection" })
        assertEquals("asked", done.last())
        assertFalse("vector db row" in done)
    }

    @Test
    fun `where there is no index the keys go at once and nothing waits`() = runTest {
        val service = service(index = null)
        service.run(job)
        assertEquals(listOf("content", "keys", "keys", "vector db row"), done)
        now = now.plus(FINAL_SWEEP_DELAY)
        assertEquals(PurgeOutcome.Done, service.run(job))
        assertEquals(emptyList(), asked)
    }
}
