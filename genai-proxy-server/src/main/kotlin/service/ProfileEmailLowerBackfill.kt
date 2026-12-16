package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.CustomerProfileRepository.Companion.emailLowerOf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import org.slf4j.LoggerFactory
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * Gives every existing CustomerProfile row with an email its emailLower, the
 * key of `emailIndex`, once. Onboarding writes emailLower on new rows; this
 * covers the rows written before it did.
 *
 * Runs on boot in the background and never delays startup. Reads the marker
 * item first (one GetItem) and stops when it exists; otherwise Scans
 * CustomerProfile, which is allowed here because it is a one-time job and not
 * a request path. Safe on every instance at once: each row update requires
 * the row to exist without emailLower, and the marker put requires no marker.
 * A failure leaves the marker unwritten, so the next boot tries again. Logs
 * counts only, never an email.
 */
class ProfileEmailLowerBackfill(
    private val profiles: CustomerProfileRepository,
    private val appScope: AppScope,
) {
    private val logger = LoggerFactory.getLogger(ProfileEmailLowerBackfill::class.java)

    data class Result(val alreadyDone: Boolean, val scanned: Int = 0, val updated: Int = 0)

    fun start(): Job = appScope.launch {
        try {
            run()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("Profile emailLower backfill failed ({}); the next boot retries", e.javaClass.simpleName)
        }
    }

    suspend fun run(): Result {
        if (profiles.isEmailLowerBackfillDone()) return Result(alreadyDone = true)
        var scanned = 0
        var updated = 0
        var startKey: Map<String, AttributeValue>? = null
        do {
            val page = profiles.scanProfilesWithoutEmailLower(startKey)
            for (row in page.rows) {
                scanned++
                val emailLower = emailLowerOf(row.email) ?: continue
                if (profiles.setEmailLower(row.sub, row.client, emailLower)) updated++
            }
            startKey = page.nextKey
        } while (startKey != null)
        profiles.markEmailLowerBackfillDone(updated)
        logger.info("Profile emailLower backfill done: {} rows read, {} updated", scanned, updated)
        return Result(alreadyDone = false, scanned = scanned, updated = updated)
    }
}
