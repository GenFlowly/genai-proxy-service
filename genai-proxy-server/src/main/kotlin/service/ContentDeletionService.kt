package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.observability.Metrics
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.CustomerDocumentsPurger
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.S3Provider
import com.genflowly.repository.ActivityDetailRepository
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.PurgeRepository
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.slf4j.LoggerFactory
import software.amazon.awssdk.services.s3.model.S3Exception

/**
 * Permanent deletion of one conversation, everywhere we store it, and of the
 * coding records of an agent's deleted test run.
 *
 * A request removes what makes the item reachable before it returns, so no
 * listing, link or search can show it again: a conversation's row and every
 * share of it (its public link included). A job in PurgeJobs
 * ([PurgeJobWorker] resumes it after a restart or failure) then deletes the
 * rest in stages:
 *
 * - Conversation: the files its messages reference and its replies' step
 *   texts, then the messages and the rows about it (vector-DB queue,
 *   memory-extraction bookkeeping, instruction usage, the coding jobs its
 *   runs made, whoever ran them, the excerpt and title of reports on it),
 *   then its vectors.
 * - Note: its row, its batch-mode document, every version, then its vectors.
 *   Nothing starts such a job any more: this finishes the deletions asked for
 *   while the apps had notes, which stay open until the vectors are gone.
 * - Test run: [AgentTestRunRepository] has deleted its row and record; the
 *   job deletes its coding jobs' audit records and the retrieval server's
 *   copies of them.
 *
 * The index is told of a conversation once its messages are gone, and again
 * after the final sweep: that message is a job of its own ([IndexEvents]).
 *
 * The vectors live in the customer's vector DB, which may be unreachable: the
 * job then stays open and retries until they are gone, and
 * [PurgeEscalation] tells support once it has taken too long; an admin can
 * waive the vectors of a vector DB that is gone for good ([PurgeJob.vectorsWaived]).
 *
 * A deleted conversation takes no message, but an encoding run still in
 * flight can write after a stage ran, so [FINAL_SWEEP_DELAY] after the
 * request every stage runs once more. Deleting the same thing after that
 * starts the job again. Facts learned from the item stay: they are managed in
 * Settings, and other conversations may have taught them too.
 *
 * Files are shared along the owner's own forks (a fork copies the file
 * references of the messages its caller wrote), so a file still used by
 * another conversation in the same fork tree is kept, and checked again by
 * the final sweep. A fork someone else made holds no reference to the
 * owner's files and none of their private fields
 * ([com.genflowly.utils.SharedMessageView.forkCopy]). A fork made before
 * that keeps its copies, old fields and keys included, until its own owner
 * deletes it; those fields reach no one but the message's author: every read
 * and every generation's history give anyone else the shared view
 * ([com.genflowly.models.retrieval.toConversationMessage]), and a file is
 * fetched only under the caller's own prefix. The keys outlive the files:
 * this deletion and the account purge remove the objects themselves.
 */
class ContentDeletionService(
    private val purgeJobs: PurgeJobRepository,
    private val runner: PurgeJobRunner,
    private val purge: PurgeRepository,
    private val s3Provider: S3Provider,
    private val documentsPurger: CustomerDocumentsPurger,
    private val retrievalServerClient: RetrievalServerClient,
    private val appScope: AppScope,
    /** The coding jobs' audit records, deleted with the conversation or test run whose runs made them. */
    private val codingAudit: com.genflowly.repository.CodingAuditRepository? = null,
    /** The retrieval server's copies of the coding jobs (prompt and result, diff included), deleted with them. */
    private val codingJobs: CodingJobsClient? = null,
    /** What an unreachable vector DB leads to; without it the job just keeps retrying. */
    private val escalation: PurgeEscalation? = null,
    /** Has the index drop a conversation once its messages are gone. */
    private val index: IndexEvents? = null,
    private val clock: () -> Instant = Instant::now
) : PurgeJobHandler {
    private val logger = LoggerFactory.getLogger(ContentDeletionService::class.java)

    /**
     * Deletes the conversation [conversationId], owned by [customerId], which
     * was forked from [parentId] (null if it wasn't). Returns once nothing can
     * show it; throws if that fails, and the job is retried.
     */
    suspend fun requestConversationDeletion(customerId: String, conversationId: String, parentId: String?) =
        request(PurgeJob(PurgeJobType.CONVERSATION, customerId, conversationId, clock(), parentId = parentId))

    /**
     * Deletes the coding records of [customerId]'s test run [runId], whose row and record are being
     * deleted. Returns once the job is recorded, so it is retried until done; throws if it can't be.
     */
    suspend fun requestTestRunDeletion(customerId: String, runId: String) =
        request(PurgeJob(PurgeJobType.TEST_RUN, customerId, runId, clock()))

    /**
     * Starts [requested], again if an earlier deletion of the same thing has finished. One still to
     * finish goes on as it is, and what it was asked to delete is hidden once more.
     */
    private suspend fun request(requested: PurgeJob) {
        require(AccountDeletionService.isDeletableCustomerId(requested.customerId)) { "Not a deletable customer id" }
        require(!requested.itemId.isNullOrBlank()) { "Nothing to delete" }
        val created = purgeJobs.createOrRestart(requested, dueAt = requested.requestedAt.plus(PurgeJobRunner.LEASE))
        val job = purgeJobs.get(requested.type, requested.customerId, requested.itemId) ?: requested
        try {
            hide(job)
            purgeJobs.recordStage(job, maxOf(job.stage, STAGE_HIDDEN), clock().plus(PurgeJobRunner.LEASE))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            purgeJobs.reschedule(job, clock())
            throw e
        }
        if (created) {
            Metrics.count("purge_job_total", 1.0, "type" to job.type.name.lowercase(), "status" to "requested")
            appScope.launch { runner.execute(job.copy(stage = STAGE_HIDDEN), this@ContentDeletionService) }
        }
    }

    override suspend fun run(job: PurgeJob): PurgeOutcome {
        var stage = job.stage
        suspend fun completed(next: Int) {
            stage = next
            purgeJobs.recordStage(job, next, clock().plus(PurgeJobRunner.LEASE))
        }

        if (stage < STAGE_HIDDEN) { hide(job); completed(STAGE_HIDDEN) }
        if (stage < STAGE_CONTENT) { deleteContent(job); tellIndex(job); completed(STAGE_CONTENT) }
        // A test run is listed only once it ended: no reply can add to it, and it has no vectors.
        if (job.type == PurgeJobType.TEST_RUN) return PurgeOutcome.Done
        if (stage < STAGE_VECTORS) { deleteVectors(job); completed(STAGE_VECTORS) }

        val finalSweepAt = job.requestedAt.plus(FINAL_SWEEP_DELAY)
        if (clock().isBefore(finalSweepAt)) return PurgeOutcome.WaitUntil(finalSweepAt)
        hide(job)
        deleteContent(job)
        tellIndex(job)
        deleteKeptFilesNoLongerUsed(job)
        deleteVectors(job)
        return PurgeOutcome.Done
    }

    /** Before the vectors: their vector DB being away doesn't keep the words. */
    private suspend fun tellIndex(job: PurgeJob) {
        if (job.type == PurgeJobType.CONVERSATION) index?.run { request(deletedConversation(job.customerId, job.itemId ?: return)) }
    }

    private suspend fun hide(job: PurgeJob) {
        val itemId = job.itemId ?: return
        when (job.type) {
            PurgeJobType.CONVERSATION -> {
                purge.deleteConversationShares(itemId)
                purge.deleteConversationRow(job.customerId, itemId)
            }
            PurgeJobType.NOTE -> {
                purge.deleteNoteRow(job.customerId, itemId)
                purge.deletePendingVectorRow(job.customerId, itemId)
            }
            else -> Unit
        }
    }

    private suspend fun deleteContent(job: PurgeJob) {
        val itemId = job.itemId ?: return
        when (job.type) {
            PurgeJobType.CONVERSATION -> {
                deleteConversationFiles(job, itemId)
                deleteActivityDetails(job, itemId)
                val messages = purge.deleteMessages(itemId)
                purge.deleteContextSnapshots(itemId)
                purge.deletePendingVectorRows(job.customerId, itemId)
                purge.deleteMemoryBookkeeping(job.customerId, itemId)
                purge.deleteMemoryUsageOfConversation(job.customerId, itemId)
                purge.deleteInstructionUsageSeen(job.customerId, itemId)
                purge.deleteCodingPreferenceOfConversation(job.customerId, itemId)
                purge.scrubReportsOn(itemId)
                codingAudit?.deleteJobsOfConversation(itemId)
                codingJobs?.deleteConversationJobs(job.customerId, listOf(itemId))
                if (messages > 0) logger.info("Deleted {} message(s) of conversation {}", messages, itemId)
            }
            PurgeJobType.NOTE -> {
                if (documentsPurger.isConfigured) documentsPurger.purgeNote(job.customerId, itemId)
            }
            PurgeJobType.TEST_RUN -> {
                codingAudit?.deleteJobsOfRun(job.customerId, itemId)
                codingJobs?.deleteRunJobs(job.customerId, listOf(itemId))
            }
            else -> Unit
        }
    }

    /**
     * Deletes the files the conversation's messages reference under the
     * owner's own prefix, except those another conversation in its fork tree
     * still uses; those are recorded on the job for the final sweep.
     */
    private suspend fun deleteConversationFiles(job: PurgeJob, conversationId: String) {
        val prefix = "customers/${job.customerId}/attachments/"
        val candidates = purge.messageFileKeys(conversationId).filterTo(mutableSetOf()) { it.startsWith(prefix) }
        if (candidates.isEmpty()) return
        val used = fileKeysUsedByForkTree(job, conversationId)
        val kept = candidates.intersect(used)
        deleteFiles(job, candidates - kept)
        purgeJobs.recordKeptFiles(job, kept)
    }

    /**
     * Deletes the step texts of the conversation's replies, kept under each
     * author's prefix: the owner's and every other author's still named by a
     * message. Best effort: the texts are only reachable through their
     * messages, which this stage deletes next, and account deletion removes
     * whatever is left under an author's prefix.
     */
    private suspend fun deleteActivityDetails(job: PurgeJob, conversationId: String) {
        if (!s3Provider.isConfigured) return
        try {
            val authors = purge.messageAuthorIds(conversationId) + job.customerId
            val prefixes = authors.mapNotNull { ActivityDetailRepository.conversationPrefix(it, conversationId) }
            val keys = prefixes.flatMap { s3Provider.listKeys(it) }
            if (keys.isNotEmpty()) {
                val failed = s3Provider.deleteObjects(keys)
                if (failed.isNotEmpty()) logger.warn("{} step text record(s) of conversation {} could not be deleted", failed.size, conversationId)
            }
            prefixes.forEach { deleteVersions(job) { s3Provider.deleteAllVersions(it) } }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("Step texts of conversation {} could not be deleted: {}", conversationId, e.message)
        }
    }

    private suspend fun deleteKeptFilesNoLongerUsed(job: PurgeJob) {
        val conversationId = job.itemId ?: return
        val kept = purgeJobs.get(job.type, job.customerId, conversationId)?.keptFileKeys.orEmpty()
        if (kept.isEmpty()) return
        val unused = kept - fileKeysUsedByForkTree(job, conversationId)
        deleteFiles(job, unused)
        purgeJobs.forgetKeptFiles(job, unused)
    }

    /** Deletes [keys] and the noncurrent versions the versioned bucket keeps of them. */
    private suspend fun deleteFiles(job: PurgeJob, keys: Set<String>) {
        if (keys.isEmpty()) return
        check(s3Provider.isConfigured) { "ATTACHMENTS_BUCKET is not set" }
        val failed = s3Provider.deleteObjects(keys.toList())
        check(failed.isEmpty()) { "${failed.size} file(s) could not be deleted" }
        for (key in keys) deleteVersions(job) { s3Provider.deleteAllVersions(key) { it == key } }
    }

    /**
     * Runs [delete], a version purge. Without s3:ListBucketVersions and
     * s3:DeleteObjectVersion (403) the job says so and goes on: the bucket's
     * lifecycle rule expires noncurrent versions.
     */
    private suspend fun deleteVersions(job: PurgeJob, delete: suspend () -> Int) {
        try {
            delete()
        } catch (e: S3Exception) {
            if (e.statusCode() != 403) throw e
            purgeJobs.addWarning(job, AccountDeletionService.VERSIONS_NOT_PERMITTED)
        }
    }

    /** The file keys the other conversations in [conversationId]'s fork tree still reference. */
    private suspend fun fileKeysUsedByForkTree(job: PurgeJob, conversationId: String): Set<String> {
        val others = forkTree(conversationId, job.parentId, purge.conversationParents(job.customerId)) - conversationId
        return others.flatMapTo(mutableSetOf()) { purge.messageFileKeys(it) }
    }

    private suspend fun deleteVectors(job: PurgeJob) {
        val itemId = job.itemId ?: return
        if (job.vectorsWaived) {
            logger.warn("Deletion job {}: an admin waived its vectors", job.jobKey)
            return purgeJobs.addWarning(job, AccountDeletionService.VECTORS_WAIVED)
        }
        try {
            when (job.type) {
                PurgeJobType.CONVERSATION -> retrievalServerClient.deleteConversationVectors(job.customerId, itemId)
                PurgeJobType.NOTE -> check(retrievalServerClient.deleteNoteVectors(job.customerId, itemId)) {
                    "Vector delete failed"
                }
                else -> Unit
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Never finished without the vectors: the job retries until they
            // are gone, and support is told once it has taken too long.
            escalation?.failed(job, e) ?: throw e
        }
    }

    companion object {
        const val STAGE_HIDDEN = 1
        const val STAGE_CONTENT = 2
        const val STAGE_VECTORS = 3

        val FINAL_SWEEP_DELAY: Duration = Duration.ofMinutes(15)

        /**
         * Every conversation connected to [conversationId] by forking,
         * [conversationId] included. [parents] maps each existing conversation
         * to the one it was forked from; [parentId] is [conversationId]'s own
         * parent, kept on the job because its row may already be gone.
         */
        internal fun forkTree(conversationId: String, parentId: String?, parents: Map<String, String?>): Set<String> {
            val neighbours = mutableMapOf<String, MutableSet<String>>()
            fun link(a: String, b: String) {
                neighbours.getOrPut(a) { mutableSetOf() } += b
                neighbours.getOrPut(b) { mutableSetOf() } += a
            }
            parents.forEach { (child, parent) -> if (parent != null) link(child, parent) }
            if (parentId != null) link(conversationId, parentId)

            val tree = mutableSetOf(conversationId)
            val queue = ArrayDeque(listOf(conversationId))
            while (queue.isNotEmpty()) {
                for (next in neighbours[queue.removeFirst()].orEmpty()) {
                    if (tree.add(next)) queue.addLast(next)
                }
            }
            return tree
        }
    }
}
