package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexEventType
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.S3Provider
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.PurgeRepository
import com.genflowly.service.ContentDeletionService.Companion.FINAL_SWEEP_DELAY
import com.genflowly.service.ContentDeletionService.Companion.STAGE_CONTENT
import com.genflowly.service.ContentDeletionService.Companion.STAGE_HIDDEN
import com.genflowly.service.ContentDeletionService.Companion.STAGE_CONTENT
import io.mockk.MockKMatcherScope
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.coVerifyOrder
import io.mockk.every
import io.mockk.mockk
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * Deleting one conversation. Pinned here: the request makes it
 * unreachable before it returns; files go before the messages that name
 * them, and both before the vectors; a file another fork still uses is kept
 * and checked again by the final sweep; the final sweep repeats every stage.
 * A chat's coding jobs, whoever ran them, and a test run's go too, retried
 * until the retrieval server has deleted them.
 */
class ContentDeletionServiceTest {

    private val jobs = mockk<PurgeJobRepository>(relaxed = true)
    private val purge = mockk<PurgeRepository>(relaxed = true)
    private val s3 = mockk<S3Provider>()
    private var now: Instant = Instant.parse("2026-11-05T12:00:00Z")
    private val runner = PurgeJobRunner(jobs) { now }
    private val index = mockk<IndexEvents>(relaxed = true) {
        every { deletedConversation(any(), any()) } answers { IndexEvent.deletedConversation(firstArg(), secondArg(), now) }
    }
    private fun MockKMatcherScope.chatDeleted(): IndexEvent = match { it.type == IndexEventType.DELETE && it.customerId == "CU1" && it.parentKey == "C1" }
    private val service = ContentDeletionService(jobs, runner, purge, s3, AppScope(), index = index) { now }
    private val audit = mockk<CodingAuditRepository>(relaxed = true)
    private val coding = mockk<CodingJobsClient>()
    private val withCoding = ContentDeletionService(jobs, runner, purge, s3, AppScope(), audit, coding, index) { now }

    private val upload = "customers/CU1/attachments/up-1"
    private val generated = "customers/CU1/attachments/pdf-1"
    private val shared = "customers/CU1/attachments/shared-1"
    private val foreign = "customers/CU9/attachments/theirs"

    init {
        every { s3.isConfigured } returns true
        coEvery { s3.deleteObjects(any()) } returns emptyList()
        coEvery { s3.deleteAllVersions(any(), any()) } returns 0
        coEvery { s3.listKeys(any()) } returns emptyList()
        coEvery { purge.messageFileKeys("C1") } returns setOf(upload, generated, foreign)
        coEvery { purge.conversationParents("CU1") } returns mapOf("C2" to null)
        coEvery { coding.deleteConversationJobs(any(), any()) } returns 1
        coEvery { coding.deleteRunJobs(any(), any()) } returns 1
    }

    private fun testRun(stage: Int, attempts: Int = 1) =
        PurgeJob(PurgeJobType.TEST_RUN, "CU1", "test_CU1_abc", now, stage, attempts, "2026-11-05T11:00:00Z")

    private fun MockKMatcherScope.testRunJob(): PurgeJob = match { it.jobKey == "TEST_RUN#CU1#test_CU1_abc" }

    private fun conversation(stage: Int, requestedAt: Instant = now, attempts: Int = 1, parentId: String? = null) =
        PurgeJob(PurgeJobType.CONVERSATION, "CU1", "C1", requestedAt, stage, attempts, "2026-11-05T11:00:00Z", parentId = parentId)

    private fun MockKMatcherScope.conversationJob(): PurgeJob = match { it.jobKey == "CONVERSATION#CU1#C1" }

    @Test
    fun `a conversation is unreachable before the request returns, and the rest follows`() = runTest {
        coEvery { jobs.createOrRestart(any(), any()) } returns true
        coEvery { jobs.get(PurgeJobType.CONVERSATION, "CU1", "C1") } returns conversation(stage = 0, parentId = "C0")

        service.requestConversationDeletion("CU1", "C1", parentId = "C0")

        coVerifyOrder {
            jobs.createOrRestart(match { it.itemId == "C1" && it.parentId == "C0" }, now.plus(PurgeJobRunner.LEASE))
            purge.deleteConversationShares("C1")
            purge.deleteConversationRow("CU1", "C1")
            jobs.recordStage(conversationJob(), STAGE_HIDDEN, any())
        }
        coVerify(timeout = 5_000) { index.request(chatDeleted()) }
        coVerify(timeout = 5_000) { jobs.reschedule(conversationJob(), now.plus(FINAL_SWEEP_DELAY)) }
    }

    @Test
    fun `a failure to hide it fails the request and leaves the job due now`() = runTest {
        coEvery { jobs.createOrRestart(any(), any()) } returns true
        coEvery { jobs.get(PurgeJobType.CONVERSATION, "CU1", "C1") } returns conversation(stage = 0)
        coEvery { purge.deleteConversationRow(any(), any()) } throws IllegalStateException("throttled")

        assertFailsWith<IllegalStateException> { service.requestConversationDeletion("CU1", "C1", null) }

        coVerify { jobs.reschedule(conversationJob(), now) }
        coVerify(exactly = 0) { index.request(any()) }
    }

    @Test
    fun `ids that could widen a file prefix are refused`() = runTest {
        assertFailsWith<IllegalArgumentException> { service.requestConversationDeletion("CU/1", "C1", null) }
        assertFailsWith<IllegalArgumentException> { service.requestConversationDeletion("CU1", "", null) }
        coVerify(exactly = 0) { jobs.createOrRestart(any(), any()) }
    }

    @Test
    fun `files go before the messages that name them, and the index is told after both`() = runTest {
        val outcome = service.run(conversation(stage = STAGE_HIDDEN))

        assertEquals(PurgeOutcome.WaitUntil(now.plus(FINAL_SWEEP_DELAY)), outcome)
        coVerifyOrder {
            s3.deleteObjects(match { it.toSet() == setOf(upload, generated) })
            purge.deleteMessages("C1")
            purge.deleteContextSnapshots("C1")
            purge.deletePendingVectorRows("CU1", "C1")
            purge.deleteMemoryBookkeeping("CU1", "C1")
            purge.deleteMemoryUsageOfConversation("CU1", "C1")
            purge.deleteInstructionUsageSeen("CU1", "C1")
            purge.deleteCodingPreferenceOfConversation("CU1", "C1")
            index.request(chatDeleted())
            jobs.recordStage(conversationJob(), STAGE_CONTENT, any())
        }
    }

    @Test
    fun `reports on the conversation lose their excerpt and title with its content, and again in the final sweep (F-24)`() = runTest {
        service.run(conversation(stage = STAGE_HIDDEN))
        coVerify(exactly = 1) { purge.scrubReportsOn("C1") }

        now = now.plus(FINAL_SWEEP_DELAY)
        service.run(conversation(stage = STAGE_CONTENT, requestedAt = now.minus(FINAL_SWEEP_DELAY)))
        coVerify(exactly = 2) { purge.scrubReportsOn("C1") }
    }

    @Test
    fun `a deleted file's noncurrent versions go with it, and another owner's never (F-25)`() = runTest {
        service.run(conversation(stage = STAGE_HIDDEN))

        coVerifyOrder {
            s3.deleteObjects(match { it.toSet() == setOf(upload, generated) })
            s3.deleteAllVersions(upload, any())
        }
        coVerify { s3.deleteAllVersions(generated, any()) }
        coVerify(exactly = 0) { s3.deleteAllVersions(foreign, any()) }
    }

    @Test
    fun `without the version permissions the job says so and the conversation's deletion goes on (F-25)`() = runTest {
        coEvery { s3.deleteAllVersions(any(), any()) } throws
            software.amazon.awssdk.services.s3.model.S3Exception.builder().statusCode(403).message("Access Denied").build()

        service.run(conversation(stage = STAGE_HIDDEN))

        coVerify { jobs.addWarning(conversationJob(), match { it.startsWith("file_versions_kept") }) }
        coVerify { purge.deleteMessages("C1") }
    }

    @Test
    fun `every author's step texts of the conversation go before its messages`() = runTest {
        val ownerTexts = "customers/CU1/activity/C1/a1.json"
        val editorTexts = "customers/CU2/activity/C1/a2.json"
        coEvery { purge.messageAuthorIds("C1") } returns setOf("CU1", "CU2")
        coEvery { s3.listKeys("customers/CU1/activity/C1/") } returns listOf(ownerTexts)
        coEvery { s3.listKeys("customers/CU2/activity/C1/") } returns listOf(editorTexts)

        service.run(conversation(stage = STAGE_HIDDEN))

        coVerifyOrder {
            s3.deleteObjects(listOf(ownerTexts, editorTexts))
            purge.deleteMessages("C1")
        }
    }

    @Test
    fun `step texts that can't be deleted never stop the deletion`() = runTest {
        coEvery { s3.listKeys(any()) } throws IllegalStateException("S3 down")

        val outcome = service.run(conversation(stage = STAGE_HIDDEN))

        assertEquals(PurgeOutcome.WaitUntil(now.plus(FINAL_SWEEP_DELAY)), outcome)
        coVerify { purge.deleteMessages("C1") }
        coVerify { index.request(chatDeleted()) }
    }

    @Test
    fun `another owner's files are never deleted`() = runTest {
        service.run(conversation(stage = STAGE_HIDDEN))

        coVerify(exactly = 0) { s3.deleteObjects(match { foreign in it }) }
    }

    @Test
    fun `a file a fork still uses is kept and recorded`() = runTest {
        coEvery { purge.messageFileKeys("C1") } returns setOf(upload, shared)
        coEvery { purge.conversationParents("CU1") } returns mapOf("C2" to "C1", "C3" to null)
        coEvery { purge.messageFileKeys("C2") } returns setOf(shared)

        service.run(conversation(stage = STAGE_HIDDEN))

        coVerify { s3.deleteObjects(listOf(upload)) }
        coVerify { jobs.recordKeptFiles(conversationJob(), setOf(shared)) }
        coVerify(exactly = 0) { purge.messageFileKeys("C3") }
    }

    @Test
    fun `a conversation without files reads no other conversation`() = runTest {
        coEvery { purge.messageFileKeys("C1") } returns emptySet()

        service.run(conversation(stage = STAGE_HIDDEN))

        coVerify(exactly = 0) { purge.conversationParents(any()) }
        coVerify(exactly = 0) { s3.deleteObjects(any()) }
    }

    @Test
    fun `a resumed job skips the stages it finished`() = runTest {
        assertEquals(PurgeOutcome.WaitUntil(now.plus(FINAL_SWEEP_DELAY)), service.run(conversation(stage = STAGE_CONTENT)))

        coVerify(exactly = 0) { purge.deleteMessages(any()) }
        coVerify(exactly = 0) { index.request(any()) }
    }

    @Test
    fun `the final sweep repeats every stage, deletes kept files no fork uses any more, then finishes`() = runTest {
        val sweep = conversation(stage = STAGE_CONTENT, requestedAt = now.minus(Duration.ofMinutes(16)), parentId = "C0")
        coEvery { purge.messageFileKeys("C1") } returns emptySet()
        coEvery { jobs.get(PurgeJobType.CONVERSATION, "CU1", "C1") } returns sweep.copy(keptFileKeys = setOf(shared))
        coEvery { purge.conversationParents("CU1") } returns emptyMap()
        coEvery { purge.messageFileKeys("C0") } returns emptySet()

        val outcome = service.run(sweep)

        assertEquals(PurgeOutcome.Done, outcome)
        coVerify { purge.deleteConversationRow("CU1", "C1") }
        coVerify { purge.deleteMessages("C1") }
        coVerify { s3.deleteObjects(listOf(shared)) }
        coVerify { jobs.forgetKeptFiles(conversationJob(), setOf(shared)) }
        coVerify { index.request(chatDeleted()) }
    }

    @Test
    fun `files S3 refuses to delete fail the stage, so the messages stay to try again`() = runTest {
        coEvery { s3.deleteObjects(any()) } returns listOf(upload)

        assertFailsWith<IllegalStateException> { service.run(conversation(stage = STAGE_HIDDEN)) }

        coVerify(exactly = 0) { purge.deleteMessages(any()) }
    }

    @Test
    fun `a job that stood at its vectors, or was past them, goes on to its final sweep and ends (UA-992)`() = runTest {
        for (stage in listOf(STAGE_CONTENT, 3)) {
            val waited = conversation(stage = stage, requestedAt = now.minus(Duration.ofDays(1)), attempts = 40)
            assertEquals(PurgeOutcome.Done, service.run(waited), "stage $stage")
        }
        coVerify(exactly = 2) { purge.deleteMessages("C1") }
        coVerify(exactly = 2) { index.request(chatDeleted()) }
    }

    @Test
    fun `a conversation's coding jobs go with its messages, whoever ran them`() = runTest {
        withCoding.run(conversation(stage = STAGE_HIDDEN))

        coVerifyOrder {
            purge.deleteMessages("C1")
            audit.deleteJobsOfConversation("C1")
            coding.deleteConversationJobs("CU1", listOf("C1"))
            index.request(chatDeleted())
            jobs.recordStage(conversationJob(), STAGE_CONTENT, any())
        }
    }

    @Test
    fun `coding jobs the retrieval server can't delete fail the content stage, to be retried`() = runTest {
        coEvery { coding.deleteConversationJobs("CU1", listOf("C1")) } throws IllegalStateException("Coding job delete failed: 503")

        assertFailsWith<IllegalStateException> { withCoding.run(conversation(stage = STAGE_HIDDEN)) }

        coVerify(exactly = 0) { jobs.recordStage(conversationJob(), STAGE_CONTENT, any()) }
        coVerify(exactly = 0) { index.request(any()) }
    }

    @Test
    fun `the final sweep deletes the coding jobs again`() = runTest {
        coEvery { purge.messageFileKeys("C1") } returns emptySet()
        val sweep = conversation(stage = STAGE_CONTENT, requestedAt = now.minus(Duration.ofMinutes(16)))

        assertEquals(PurgeOutcome.Done, withCoding.run(sweep))

        coVerify(exactly = 1) { coding.deleteConversationJobs("CU1", listOf("C1")) }
        coVerify(exactly = 1) { audit.deleteJobsOfConversation("C1") }
    }

    @Test
    fun `a test run's coding records are deleted by a job that is retried until done`() = runTest {
        coEvery { jobs.createOrRestart(any(), any()) } returns true
        coEvery { jobs.get(PurgeJobType.TEST_RUN, "CU1", "test_CU1_abc") } returns testRun(stage = 0)

        withCoding.requestTestRunDeletion("CU1", "test_CU1_abc")

        coVerify { jobs.createOrRestart(match { it.type == PurgeJobType.TEST_RUN && it.itemId == "test_CU1_abc" }, now.plus(PurgeJobRunner.LEASE)) }
        coVerify(timeout = 5_000) { coding.deleteRunJobs("CU1", listOf("test_CU1_abc")) }
        coVerify(timeout = 5_000) { jobs.complete(testRunJob(), now) }
    }

    @Test
    fun `a test run's audit records and the retrieval server's jobs go, and nothing else`() = runTest {
        assertEquals(PurgeOutcome.Done, withCoding.run(testRun(stage = STAGE_HIDDEN)))

        coVerifyOrder {
            audit.deleteJobsOfRun("CU1", "test_CU1_abc")
            coding.deleteRunJobs("CU1", listOf("test_CU1_abc"))
            jobs.recordStage(testRunJob(), STAGE_CONTENT, any())
        }
        coVerify(exactly = 0) { purge.deleteMessages(any()) }
        coVerify(exactly = 0) { index.request(any()) }
        coVerify(exactly = 0) { jobs.reschedule(any(), any()) }
    }

    @Test
    fun `a test run's jobs the retrieval server can't delete are retried with backoff`() = runTest {
        coEvery { coding.deleteRunJobs(any(), any()) } throws IllegalStateException("Coding job delete failed: 503")

        runner.execute(testRun(stage = STAGE_HIDDEN, attempts = 1), withCoding)

        coVerify { jobs.recordError(testRunJob(), "Coding job delete failed: 503") }
        coVerify { jobs.reschedule(testRunJob(), now.plusSeconds(PurgeJobRunner.retryDelaySeconds(1))) }
        coVerify(exactly = 0) { jobs.complete(any(), any()) }
    }

    @Test
    fun `the fork tree follows parents and children, and the deleted conversation's own parent`() {
        val parents = mapOf("C2" to "C1", "C3" to "C2", "C4" to null, "C0" to "CA", "CA" to null, "X" to "Y")

        assertEquals(setOf("C1", "C2", "C3", "C0", "CA"), ContentDeletionService.forkTree("C1", "C0", parents))
        assertEquals(setOf("C1", "C2", "C3"), ContentDeletionService.forkTree("C1", null, parents))
        assertEquals(setOf("C4"), ContentDeletionService.forkTree("C4", null, parents))
    }
}
