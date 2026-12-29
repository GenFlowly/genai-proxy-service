package com.genflowly.service

import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexEventType
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.IndexProgressRepository
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import org.slf4j.LoggerFactory

/**
 * The index's part of an account's deletion (encoding-server/development.md, "Deleting a customer"). The indexer clears its
 * tables, the vectors and what embedding vendors hold for the customer, and needs their embedding keys and their vector DB's
 * row for the last two; so those wait for it, keys at most [KEYS_FOR] and one wait between two attempts.
 *
 * Two events: one with the time of the request, sent as soon as the records are gone, and one made after the final sweep,
 * for what was saved meanwhile. The second one's time is kept as a step of the job, since the same event is sent again
 * every day until the indexer says that it is done.
 */
class CustomerIndexDeletion(
    private val events: IndexEvents,
    private val progress: IndexProgressRepository,
    private val jobs: PurgeJobRepository,
    private val credentials: CustomerCredentialsRepository,
    private val clock: () -> Instant = Instant::now,
) {
    private val logger = LoggerFactory.getLogger(CustomerIndexDeletion::class.java)

    /** Has the index delete the customer: the first time, and again on every day it isn't done. Call it once the records are gone. */
    suspend fun tell(job: PurgeJob, steps: MutableSet<String>) {
        val at = lastAskedFor(steps) ?: IndexEvent.microseconds(job.requestedAt)
        val sent = "$SENT$at@${clock().atOffset(ZoneOffset.UTC).toLocalDate()}"
        if (sent in steps) return
        events.request(IndexEvent(IndexEventType.DELETE_CUSTOMER, job.customerId, occurredAt = at))
        did(job, steps, sent)
    }

    /** After the final sweep: from now on the deletion asked for at this moment is the one that counts. */
    suspend fun askAgain(job: PurgeJob, steps: MutableSet<String>) {
        if (lastAskedFor(steps) == null) did(job, steps, "$ASKED${IndexEvent.microseconds(clock())}")
        tell(job, steps)
    }

    /** Whether the final sweep is behind this job. */
    fun isAskedAgain(steps: Set<String>): Boolean = lastAskedFor(steps) != null

    fun keysAreOverdue(job: PurgeJob): Boolean = !clock().isBefore(job.requestedAt.plus(KEYS_FOR))

    /** Null once the index is done with the customer, else when to look again. */
    suspend fun lookAgainAt(job: PurgeJob, steps: Set<String>): Instant? {
        val at = checkNotNull(lastAskedFor(steps)) { "The index was not asked after the final sweep" }
        val row = progress.deletionOf(job.customerId)
        if (row != null && row.isDone && !row.occurredAt.isBefore(at)) return null
        val now = clock()
        val next = now.plus(Duration.between(at, now).coerceIn(FIRST_LOOK, LONGEST_WAIT))
        val keysUntil = job.requestedAt.plus(KEYS_FOR)
        return if (now.isBefore(keysUntil) && keysUntil.isBefore(next)) keysUntil else next
    }

    /** The customer's own vector DB is gone for good: without its connection the indexer ends the deletion. Our cluster's assignment stays. */
    suspend fun leaveVectorDb(job: PurgeJob, steps: MutableSet<String>) {
        if (LEFT in steps) return
        credentials.deleteCustomerVectorDBConfig(job.customerId)
        did(job, steps, LEFT)
        logger.warn("Deletion job {}: the index goes on without the customer's own vector DB", job.jobKey)
    }

    private fun lastAskedFor(steps: Set<String>): Instant? = steps.firstOrNull { it.startsWith(ASKED) }?.removePrefix(ASKED)?.let(Instant::parse)

    private suspend fun did(job: PurgeJob, steps: MutableSet<String>, step: String) {
        jobs.recordStep(job, step)
        steps += step
    }

    companion object {
        /** After this the keys go whether or not the indexer is done; the job's longest wait on top makes it a day. */
        val KEYS_FOR: Duration = Duration.ofHours(18)
        private val FIRST_LOOK: Duration = Duration.ofMinutes(16)
        private val LONGEST_WAIT: Duration = Duration.ofHours(6)
        private const val ASKED = "index-at:"
        private const val SENT = "index-sent:"
        private const val LEFT = "index-without-vector-db"
    }
}
