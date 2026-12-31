package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.observability.Metrics
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobReplacedException
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.slf4j.LoggerFactory

sealed interface PurgeOutcome {
    data object Done : PurgeOutcome
    data class WaitUntil(val at: Instant) : PurgeOutcome
}

/** Runs one attempt of a job from its recorded stage, throwing on failure. */
fun interface PurgeJobHandler {
    suspend fun run(job: PurgeJob): PurgeOutcome
}

/**
 * One attempt of a deletion job and what follows it: completion, a scheduled
 * re-run, or an error recorded with backoff.
 */
class PurgeJobRunner(
    private val purgeJobs: PurgeJobRepository,
    private val clock: () -> Instant = Instant::now
) {
    private val logger = LoggerFactory.getLogger(PurgeJobRunner::class.java)

    suspend fun execute(job: PurgeJob, handler: PurgeJobHandler) {
        val type = job.type.name.lowercase()
        try {
            when (val outcome = handler.run(job)) {
                PurgeOutcome.Done -> {
                    if (!purgeJobs.complete(job, clock())) return
                    Metrics.count("purge_job_total", 1.0, "type" to type, "status" to "done")
                    if (job.type != PurgeJobType.INDEX_EVENT) logger.info("Deletion job {} finished", job.jobKey)
                }
                is PurgeOutcome.WaitUntil -> purgeJobs.reschedule(job, outcome.at)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: PurgeJobReplacedException) {
            logger.info("{}; this attempt ends", e.message)
        } catch (e: Exception) {
            val retryAt = clock().plusSeconds(retryDelaySeconds(job.attempts))
            Metrics.count("purge_job_total", 1.0, "type" to type, "status" to "failed")
            logger.error("Deletion job {} failed; retrying at {}", job.jobKey, retryAt, e)
            try {
                purgeJobs.recordError(job, e.message ?: e.javaClass.simpleName)
                purgeJobs.reschedule(job, retryAt)
            } catch (recordFailure: Exception) {
                logger.warn("Could not reschedule deletion job {}: {}", job.jobKey, recordFailure.message)
            }
        }
    }

    companion object {
        /** How long a claimed or running job is hidden from other sweeps. */
        val LEASE: Duration = Duration.ofMinutes(30)

        // Wait before the next attempt: 1 min, 5 min, 30 min, 2 h, then every 6 h.
        private val BACKOFF_SECONDS = listOf(60L, 300L, 1800L, 7200L, 21600L)

        fun retryDelaySeconds(attempts: Int): Long = BACKOFF_SECONDS[(attempts - 1).coerceIn(0, BACKOFF_SECONDS.lastIndex)]
    }
}

/**
 * Every [SWEEP_INTERVAL], claims the due jobs of every type and runs each
 * with its handler: deletions a restart or failure interrupted, retries, and
 * final sweeps. Safe on every instance: the claim is conditional.
 */
class PurgeJobWorker(
    private val purgeJobs: PurgeJobRepository,
    private val runner: PurgeJobRunner,
    private val handlers: Map<PurgeJobType, PurgeJobHandler>,
    private val appScope: AppScope,
    private val clock: () -> Instant = Instant::now
) {
    private val logger = LoggerFactory.getLogger(PurgeJobWorker::class.java)

    fun start() {
        appScope.launch {
            logger.info("Deletion job sweep started (every ${SWEEP_INTERVAL.seconds}s)")
            while (true) {
                try {
                    processDueJobs()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    logger.warn("Deletion job sweep failed: ${e.message}")
                }
                delay(SWEEP_INTERVAL.toMillis())
            }
        }
    }

    /**
     * One sweep, until nothing is due. An account whose jobs took [ACCOUNT_SHARE] of it leaves its others
     * to the next one, so a slow vector DB holds up nobody else's. Package-visible for tests.
     */
    internal suspend fun processDueJobs() {
        val met = mutableSetOf<String>()
        val spent = mutableMapOf<String, Duration>()
        fun mayRun(job: PurgeJob) = spent.getOrDefault(job.customerId, Duration.ZERO) < ACCOUNT_SHARE
        while (true) {
            val due = purgeJobs.dueJobs(clock(), BATCH_SIZE) { it.jobKey !in met && mayRun(it) }.filter { met.add(it.jobKey) }
            if (due.isEmpty()) return
            for (next in due) {
                val handler = handlers[next.type] ?: continue
                if (!mayRun(next)) continue
                val job = purgeJobs.claim(next, clock().plus(PurgeJobRunner.LEASE)) ?: continue
                val from = clock()
                runner.execute(job, handler)
                spent.merge(job.customerId, Duration.between(from, clock()), Duration::plus)
            }
        }
    }

    private companion object {
        val SWEEP_INTERVAL: Duration = Duration.ofSeconds(60)
        const val BATCH_SIZE = 25
        val ACCOUNT_SHARE: Duration = Duration.ofSeconds(60)
    }
}
