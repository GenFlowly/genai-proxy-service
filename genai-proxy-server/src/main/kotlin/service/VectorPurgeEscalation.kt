package com.genflowly.service

import com.genflowly.observability.Metrics
import com.genflowly.providers.SnsNotifier
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import org.slf4j.LoggerFactory

/**
 * What a deletion job does when the customer's vector DB can't be reached.
 * The vector DB is the customer's own (or the platform cluster they are
 * assigned to): its cluster may be gone or its credentials revoked. The
 * attempt fails, so the job stays open and [PurgeJobRunner] retries it with
 * backoff (every 6 h at most) for as long as it takes; nothing finishes
 * without the vectors. Once [after] has passed since the deletion was asked
 * for, the job is flagged [VECTORS_UNREACHABLE] and support is told once, by
 * ids only, to resolve it with the customer or the cluster.
 */
class VectorPurgeEscalation(
    private val purgeJobs: PurgeJobRepository,
    private val support: SnsNotifier?,
    private val after: Duration = Duration.ofDays(com.genflowly.config.AppConfig.DEFAULT_VECTOR_PURGE_ESCALATION_DAYS),
    private val clock: () -> Instant = Instant::now,
) {
    private val logger = LoggerFactory.getLogger(VectorPurgeEscalation::class.java)

    /** Records [cause] for [job]'s vectors, escalates once past [after], and rethrows it. */
    suspend fun failed(job: PurgeJob, cause: Exception): Nothing {
        if (!clock().isBefore(job.requestedAt.plus(after)) && purgeJobs.addWarningOnce(job, VECTORS_UNREACHABLE)) {
            logger.warn("Deletion job {}: the customer's vector DB has not been reachable for {} day(s)", job.jobKey, after.toDays())
            Metrics.count("purge_job_total", 1.0, "type" to job.type.name.lowercase(), "status" to "vectors_unreachable")
            try {
                support?.notifySupport(SUBJECT, message(job))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn("Deletion job {}: could not tell support about the unreachable vector DB: {}", job.jobKey, e.message)
                purgeJobs.removeWarning(job, VECTORS_UNREACHABLE)
            }
        }
        throw cause
    }

    /** Ids and dates only: no names, no text of the customer's, no error detail that could carry a host or a key. */
    private fun message(job: PurgeJob): String = buildString {
        appendLine("A deletion job can't delete the customer's vectors: their vector DB has not been reachable for ${after.toDays()} day(s).")
        appendLine()
        appendLine("Job: ${job.jobKey}")
        appendLine("Type: ${job.type.name}")
        appendLine("Customer: ${job.customerId}")
        job.itemId?.let { appendLine("Item: $it") }
        appendLine("Requested: ${job.requestedAt}")
        appendLine()
        appendLine("The job keeps retrying every 6 hours and keeps the vector DB credentials until the vectors are gone.")
        append("Everything else the job deletes is already gone. Look the job up in PurgeJobs by its key.")
    }

    companion object {
        const val VECTORS_UNREACHABLE =
            "vectors_unreachable: the customer's vector DB could not be reached; the job keeps retrying and keeps its credentials"
        private const val SUBJECT = "Deletion waiting on an unreachable vector DB"
    }
}
