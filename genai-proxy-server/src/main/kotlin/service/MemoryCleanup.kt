package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexKind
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
 * An encoding, a usage record, or the run and reply that were just learning it can still be written after
 * its step ran, so all of it is done once more, [ContentDeletionService.FINAL_SWEEP_DELAY] after the request;
 * the job keeps the ids of the chats and runs for it.
 *
 * A Mac may make a memory again under the same id. Nothing of one that is there is deleted, and a new
 * deletion's job isn't touched by what an attempt at the old one still does ([PurgeJobRepository]).
 */
class MemoryCleanup(
    private val purgeJobs: PurgeJobRepository,
    private val runner: PurgeJobRunner,
    private val memories: MemoryRepository,
    private val conversations: ConversationService,
    private val purge: PurgeRepository,
    private val appScope: AppScope,
    /** Has the index drop the memory, its vectors included. */
    private val index: IndexEvents? = null,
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

    override suspend fun run(job: PurgeJob): PurgeOutcome = when (job.type) {
        PurgeJobType.MEMORY -> forget(job)
        PurgeJobType.MEMORY_RUNS -> forgetRuns(job)
        PurgeJobType.MEMORY_VECTORS -> deleteLeftVectors(job)
        else -> error("Not a memory's job: ${job.type}")
    }

    /** Where a memory is shown: the chats it was learned in and the runs that wrote it. */
    private class Places(val conversationIds: Set<String>, val runIds: Set<String>)

    private suspend fun forget(job: PurgeJob): PurgeOutcome {
        val customerId = job.customerId
        val memoryId = job.itemId ?: return PurgeOutcome.Done
        if (memories.exists(customerId, memoryId)) return PurgeOutcome.Done
        var places = Places(job.conversationIds, job.runIds)

        suspend fun step(name: String, act: suspend () -> Unit) {
            if (name in job.steps) return
            act()
            purgeJobs.recordStep(job, name)
        }
        // One that can't be done now doesn't hold up another.
        allOf(
            {
                step(STEP_SHOWN) {
                    val named = placesOf(customerId, memoryId)
                    purgeJobs.recordPlaces(job, named.conversationIds, named.runIds)
                    places = Places(places.conversationIds + named.conversationIds, places.runIds + named.runIds)
                    forgetIn(places, customerId, memoryId)
                }
                step(STEP_HISTORY) { deleteHistory(customerId, memoryId) }
            },
            { step(STEP_INDEX) { tellIndex(customerId, memoryId) } },
        )

        finalSweepOf(job)?.let { return it }
        allOf(
            { forgetIn(places, customerId, memoryId) },
            { deleteHistory(customerId, memoryId) },
            { tellIndex(customerId, memoryId) },
        )
        return PurgeOutcome.Done
    }

    private suspend fun tellIndex(customerId: String, memoryId: String) {
        index?.run { request(deleted(customerId, IndexKind.MEMORY, memoryId)) }
    }

    /** When what was still in flight at the request has been written; null once that is past. */
    private fun finalSweepOf(job: PurgeJob): PurgeOutcome? =
        job.requestedAt.plus(ContentDeletionService.FINAL_SWEEP_DELAY).takeIf { clock().isBefore(it) }?.let { PurgeOutcome.WaitUntil(it) }

    /** The runs that began up to the request, and whatever memories deleted before have left. */
    private suspend fun forgetRuns(job: PurgeJob): PurgeOutcome {
        purge.memoryIdsWithHistory(job.customerId).filterNot { memories.exists(job.customerId, it) }.forEach {
            forgetIn(placesOf(job.customerId, it), job.customerId, it)
            deleteHistory(job.customerId, it)
        }
        purge.deleteMemoryRuns(job.customerId, upTo = job.requestedAt)
        return finalSweepOf(job) ?: PurgeOutcome.Done
    }

    private suspend fun placesOf(customerId: String, memoryId: String): Places {
        val changes = MemoryHistory.changesOf(memories.versionsOf(memoryId)) + memories.getChanges(customerId, memoryId)
        return Places(changes.mapNotNullTo(mutableSetOf()) { it.conversationId }, changes.mapNotNullTo(mutableSetOf()) { it.runId })
    }

    /** Runs outlive a memory because they explain its siblings, so they keep only that it existed. */
    private suspend fun forgetIn(places: Places, customerId: String, memoryId: String) {
        val replies = places.conversationIds.map { id -> suspend { conversations.removeLearnedFact(id, memoryId, customerId); Unit } }
        val runs = places.runIds.map { id ->
            suspend {
                memories.changeRunOperations(customerId, id) { operations ->
                    operations.map { if (it.memoryId == memoryId) it.copy(text = null, reason = null) else it }
                }
            }
        }
        allOf(*(replies + runs).toTypedArray())
    }

    private suspend fun deleteHistory(customerId: String, memoryId: String) {
        if (!memories.exists(customerId, memoryId)) purge.deleteMemoryHistory(customerId, memoryId)
        if (!memories.exists(customerId, memoryId)) memories.deleteVersions(memoryId)
    }

    /** A job stored before the index deleted the vectors: the index is told of its memories. */
    private suspend fun deleteLeftVectors(job: PurgeJob): PurgeOutcome {
        job.memoryIds.filterNot { memories.exists(job.customerId, it) }.forEach { tellIndex(job.customerId, it) }
        return PurgeOutcome.Done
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
        const val STEP_INDEX = "index"
    }
}
