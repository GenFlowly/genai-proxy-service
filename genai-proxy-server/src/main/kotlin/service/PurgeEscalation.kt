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
 * What a deletion job does when a step it can't finish without keeps
 * failing: the customer's vector DB that can't be reached (their own cluster
 * may be gone or its credentials revoked), or an Auth0 login the management
 * API won't delete (an expired client secret, a missing scope, throttling).
 * The job stays open and [PurgeJobRunner] retries it with backoff (every 6 h
 * at most) for as long as it takes. Once [after] has passed since the
 * deletion was asked for, the job is flagged with the [Kind]'s warning and
 * support is told once, by ids only.
 */
class PurgeEscalation(
    private val purgeJobs: PurgeJobRepository,
    private val support: SnsNotifier?,
    private val after: Duration = Duration.ofDays(com.genflowly.config.AppConfig.DEFAULT_VECTOR_PURGE_ESCALATION_DAYS),
    private val clock: () -> Instant = Instant::now,
) {
    private val logger = LoggerFactory.getLogger(PurgeEscalation::class.java)

    /** What keeps failing, the warning it flags the job with and what support is told to do. */
    enum class Kind(val warning: String, val subject: String, val what: String, val next: String) {
        VECTORS(
            VECTORS_UNREACHABLE,
            "Deletion waiting on an unreachable vector DB",
            "can't delete the customer's vectors: their vector DB has not been reachable",
            "The job keeps retrying every 6 hours and keeps the vector DB credentials until the vectors are gone. $HOW_TO_WAIVE",
        ),
        LOGIN(
            LOGIN_NOT_DELETED,
            "Deletion waiting on the Auth0 login",
            "can't delete the customer's Auth0 login: the Auth0 Management API has refused it",
            "The rest of the deletion goes on without it; the job keeps retrying the login every 6 hours. " +
                "Check the AUTH0_MGMT_* client's secret and its delete:users scope.",
        ),
        INDEX(
            INDEX_NOT_DONE,
            "Deletion waiting on the search index",
            "is waiting for the search index, which hasn't finished deleting the customer",
            "The job sends it the deletion again every day and keeps the vector DB credentials until it is done. " +
                "The indexer's alarms and log say what it waits for (encoding-server/development.md). $HOW_TO_WAIVE",
        ),
    }

    /**
     * Notes that [kind] failed again for [job]: past [after], flags the job
     * and tells support, once. A failed notification takes the flag off, so
     * the next attempt tries again. Never throws but for cancellation.
     */
    suspend fun overdue(job: PurgeJob, kind: Kind) {
        if (clock().isBefore(job.requestedAt.plus(after))) return
        try {
            if (!purgeJobs.addWarningOnce(job, kind.warning)) return
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("Deletion job {}: could not flag {}: {}", job.jobKey, kind.name, e.message)
            return
        }
        logger.warn("Deletion job {}: {} for {} day(s)", job.jobKey, kind.name.lowercase(), after.toDays())
        Metrics.count("purge_job_total", 1.0, "type" to job.type.name.lowercase(), "status" to "${kind.name.lowercase()}_overdue")
        try {
            support?.notifySupport(kind.subject, message(job, kind))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("Deletion job {}: could not tell support: {}", job.jobKey, e.message)
            runCatching { purgeJobs.removeWarning(job, kind.warning) }
        }
    }

    /** [overdue] for the vectors, then rethrows [cause]: nothing finishes without them. */
    suspend fun failed(job: PurgeJob, cause: Exception): Nothing {
        overdue(job, Kind.VECTORS)
        throw cause
    }

    /** Ids and dates only: no names, no text of the customer's, no error detail that could carry a host or a key. */
    private fun message(job: PurgeJob, kind: Kind): String = buildString {
        appendLine("A deletion job ${kind.what} for ${after.toDays()} day(s).")
        appendLine()
        appendLine("Job: ${job.jobKey}")
        appendLine("Type: ${job.type.name}")
        appendLine("Customer: ${job.customerId}")
        job.itemId?.let { appendLine("Item: $it") }
        appendLine("Requested: ${job.requestedAt}")
        appendLine()
        appendLine(kind.next)
        append("Look the job up in PurgeJobs by its key; its warnings list what else it could not do.")
    }

    companion object {
        private const val HOW_TO_WAIVE = "If the cluster is gone for good, an admin can waive the vectors: " +
            "POST /api/v1/admin/customers/{customerId}/purge-jobs/{type}/waive-vectors (?itemId= for one conversation or note) with a reason."
        const val INDEX_NOT_DONE = "index_not_done: the search index has not finished deleting the customer; the job keeps asking and keeps the vector DB credentials"

        /** The warnings after which an admin may waive the vectors. */
        val WAIVABLE = listOf(VECTORS_UNREACHABLE, INDEX_NOT_DONE)
        const val VECTORS_UNREACHABLE =
            "vectors_unreachable: the customer's vector DB could not be reached; the job keeps retrying and keeps its credentials"
        const val LOGIN_NOT_DELETED =
            "auth0_login_pending: the Auth0 Management API refused to delete the login; the job keeps retrying it"
    }
}
