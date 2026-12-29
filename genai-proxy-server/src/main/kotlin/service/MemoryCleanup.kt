package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.repository.MemoryHistory
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.PurgeRepository
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.slf4j.LoggerFactory

/**
 * Takes a deleted memory out of everything that still shows or finds it: the replies that list it, the
 * runs that learned it, its logs and versions, its vectors. Its job is stored in the transaction that
 * deletes it ([MemoryRepository.deleteMemory]) and holds its id only: which replies and runs they are is
 * read from its history, which goes after them. Every step can run twice, and [PurgeJobWorker] goes on
 * with what a restart or a failure left.
 *
 * An encoding or a usage record still in flight can write after its step ran, so the logs and vectors
 * are deleted once more, [ContentDeletionService.FINAL_SWEEP_DELAY] after the request.
 */
class MemoryCleanup(
    private val purgeJobs: PurgeJobRepository,
    private val runner: PurgeJobRunner,
    private val memories: MemoryRepository,
    private val conversations: ConversationService,
    private val purge: PurgeRepository,
    private val vectors: MemoryVectorService,
    private val appScope: AppScope,
    /** What an unreachable vector DB leads to; without it the job just keeps retrying. */
    private val escalation: PurgeEscalation? = null,
    private val clock: () -> Instant = Instant::now,
) : PurgeJobHandler {
    private val logger = LoggerFactory.getLogger(MemoryCleanup::class.java)

    /** Stores the job that deletes every run up to now; it is due at once, and [start] starts it. */
    suspend fun requestRuns(customerId: String): PurgeJob {
        val now = clock()
        return PurgeJob(PurgeJobType.MEMORY_RUNS, customerId, now.toString(), now).also { purgeJobs.createIfAbsent(it, dueAt = now) }
    }

    /** Runs the jobs of [memoryIds], just deleted, then [also], one after another in the background. */
    fun start(customerId: String, memoryIds: List<String>, also: PurgeJob? = null) {
        appScope.launch {
            memoryIds.forEach { begin(PurgeJobType.MEMORY, customerId, it) }
            also?.let { begin(it.type, it.customerId, it.itemId) }
        }
    }

    /** Runs the job unless the sweep has taken it. The sweep also runs it when this can't. */
    private suspend fun begin(type: PurgeJobType, customerId: String, itemId: String?) {
        try {
            val job = purgeJobs.get(type, customerId, itemId)?.let { purgeJobs.claim(it, clock().plus(PurgeJobRunner.LEASE)) } ?: return
            runner.execute(job, this)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("Could not start deletion job {}; the sweep will: {}", PurgeJobRepository.jobKey(type, customerId, itemId), e.message)
        }
    }

    override suspend fun run(job: PurgeJob): PurgeOutcome {
        when (job.type) {
            PurgeJobType.MEMORY -> return forget(job)
            PurgeJobType.MEMORY_RUNS -> forgetRuns(job)
            else -> error("Not a memory's job: ${job.type}")
        }
        return PurgeOutcome.Done
    }

    private suspend fun forget(job: PurgeJob): PurgeOutcome {
        val memoryId = job.itemId ?: return PurgeOutcome.Done
        // A Mac may have made it again under the same id: what is there is the new one's.
        if (memories.exists(job.customerId, memoryId)) return PurgeOutcome.Done

        suspend fun step(name: String, act: suspend () -> Unit) {
            if (name in job.steps) return
            act()
            purgeJobs.recordStep(job, name)
        }
        // One that can't be done now doesn't hold up another: a chat can't keep the vectors, nor they the text.
        allOf(
            {
                step(STEP_SHOWN) { forgetWhereShown(job.customerId, memoryId) }
                step(STEP_HISTORY) { deleteHistory(job.customerId, memoryId) }
            },
            { step(STEP_VECTORS) { deleteVectors(job, memoryId) } },
        )

        val finalSweepAt = job.requestedAt.plus(ContentDeletionService.FINAL_SWEEP_DELAY)
        if (clock().isBefore(finalSweepAt)) return PurgeOutcome.WaitUntil(finalSweepAt)
        deleteHistory(job.customerId, memoryId)
        deleteVectors(job, memoryId)
        return PurgeOutcome.Done
    }

    /** The runs up to the request, and whatever memories deleted before have left. */
    private suspend fun forgetRuns(job: PurgeJob) {
        purge.memoryIdsWithHistory(job.customerId).filterNot { memories.exists(job.customerId, it) }.forEach {
            forgetWhereShown(job.customerId, it)
            deleteHistory(job.customerId, it)
        }
        purge.deleteMemoryRuns(job.customerId, upTo = job.requestedAt)
    }

    /** Runs outlive a memory because they explain its siblings, so they keep only that it existed. */
    private suspend fun forgetWhereShown(customerId: String, memoryId: String) {
        val changes = MemoryHistory.changesOf(memories.versionsOf(memoryId)) + memories.getChanges(customerId, memoryId)
        val replies = changes.mapNotNull { it.conversationId }.distinct().map { id -> suspend { conversations.removeLearnedFact(id, memoryId, customerId); Unit } }
        val runs = changes.mapNotNull { it.runId }.distinct().map { id ->
            suspend {
                memories.changeRunOperations(customerId, id) { operations ->
                    operations.map { if (it.memoryId == memoryId) it.copy(text = null, reason = null) else it }
                }
            }
        }
        allOf(*(replies + runs).toTypedArray())
    }

    private suspend fun deleteHistory(customerId: String, memoryId: String) {
        purge.deleteMemoryHistory(customerId, memoryId)
        memories.deleteVersions(memoryId)
    }

    private suspend fun deleteVectors(job: PurgeJob, memoryId: String) {
        if (job.vectorsWaived) return purgeJobs.addWarning(job, AccountDeletionService.VECTORS_WAIVED)
        try {
            vectors.delete(job.customerId, memoryId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            escalation?.failed(job, e) ?: throw e
        }
    }

    /** Runs every one of [acts], then fails with the first failure, if any. */
    private suspend fun allOf(vararg acts: suspend () -> Unit) {
        var failure: Exception? = null
        for (act in acts) {
            try {
                act()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (failure == null) failure = e else failure.addSuppressed(e)
            }
        }
        failure?.let { throw it }
    }

    companion object {
        const val STEP_SHOWN = "shown"
        const val STEP_HISTORY = "history"
        const val STEP_VECTORS = "vectors"
    }
}
