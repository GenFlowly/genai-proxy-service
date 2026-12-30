package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexKind
import com.genflowly.observability.Metrics
import com.genflowly.providers.VectorEncodeException
import com.genflowly.repository.PendingVectorItem
import com.genflowly.repository.PendingVectorType
import com.genflowly.repository.VectorSyncPendingRepository
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.slf4j.LoggerFactory

/**
 * Retries embeds that never reached the vector DB — conversation exchanges
 * whose encoding-server pipeline run failed, and memories whose direct embed
 * failed — from the VectorSyncPending rows scheduled for a retry. Same
 * mechanism as the memory-extraction reconciler: every
 * [SWEEP_INTERVAL_SECONDS] it claims each due row (bumping attempts and
 * pushing dueAt out before running, so a crash re-dispatches later), backs
 * off between attempts and gives up after [MAX_ATTEMPTS]. An embed refused at a
 * FREE cap (429 LIMIT_REACHED) waits for the cap's reset ([limitRetryAt]). A row
 * that stops retrying stays in the table, so its record remains keyword-findable.
 * Where the index embeds ([EmbeddingPath]), a due row is handed over to it instead: what waited here as the stage changed
 * over is embedded once, by the index.
 * Safe on every instance: the claim is conditional on the dueAt it read.
 */
class VectorRetryService(
    private val vectorSyncPendingRepository: VectorSyncPendingRepository,
    private val conversationIndexingService: ConversationIndexingService,
    private val memoryExtractionService: MemoryExtractionService,
    private val appScope: AppScope,
    private val path: EmbeddingPath,
    private val index: IndexEvents,
) {
    private val logger = LoggerFactory.getLogger(VectorRetryService::class.java)

    fun start() {
        appScope.launch {
            logger.info("Vector retry sweep started (every ${SWEEP_INTERVAL_SECONDS}s)")
            while (true) {
                try {
                    processDueRetries()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    logger.warn("Vector retry sweep failed: ${e.message}")
                }
                delay(SWEEP_INTERVAL_SECONDS * 1000)
            }
        }
    }

    /** One sweep; package-visible for tests. */
    internal suspend fun processDueRetries() {
        val due = vectorSyncPendingRepository.dueRetries(Instant.now(), BATCH_SIZE)
        if (due.isEmpty()) return
        logger.info("Vector retry sweep: ${due.size} due row(s)")
        for (item in due) {
            val attempt = vectorSyncPendingRepository.startAttempt(item, retryDelaySeconds(item.attempts + 1))
                ?: continue // stored or claimed meanwhile
            retry(item, attempt)
        }
    }

    private suspend fun retry(item: PendingVectorItem, attempt: Int) {
        val label = "${item.type.token} ${item.key}"
        try {
            if (path.byTheIndex) return handOver(item)
            val exists = when (item.type) {
                PendingVectorType.CONVERSATION -> item.conversationId
                    ?.let { conversationIndexingService.retryExchange(item.customerId, it, item.key) }
                    ?: false
                PendingVectorType.MEMORY -> memoryExtractionService.retryMemoryVector(item.customerId, item.key)
                PendingVectorType.NOTE -> {
                    // Notes are never scheduled; a scheduled one is a bad row.
                    vectorSyncPendingRepository.stopRetrying(item)
                    return
                }
            }
            vectorSyncPendingRepository.clear(item.customerId, item.type, item.key)
            Metrics.count("vector_retry_total", 1.0, "type" to item.type.token, "status" to if (exists) "stored" else "gone")
            logger.info("Vector retry for $label: ${if (exists) "stored" else "record gone"} (attempt $attempt)")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val refusal = e as? VectorEncodeException
            val permanent = refusal?.permanent == true
            val retryAt = refusal?.retryAt
            if (permanent || attempt >= MAX_ATTEMPTS) {
                vectorSyncPendingRepository.stopRetrying(item)
                Metrics.count(
                    "vector_retry_total", 1.0,
                    "type" to item.type.token, "status" to if (permanent) "permanent_failure" else "attempts_exhausted"
                )
                logger.warn("Giving up on vector retry for $label after attempt $attempt: ${e.message}")
            } else if (retryAt != null) {
                val next = limitRetryAt(retryAt, Instant.now())
                Metrics.count("vector_retry_total", 1.0, "type" to item.type.token, "status" to "limit_reached")
                try {
                    vectorSyncPendingRepository.rescheduleRetry(item, next)
                    logger.info("Vector retry for $label refused until $retryAt (attempt $attempt); next attempt at $next")
                } catch (rescheduleError: Exception) {
                    // The claim already pushed the row out by the backoff, so it still comes back.
                    logger.warn("Could not move the vector retry for $label to $next: ${rescheduleError.message}")
                }
            } else {
                Metrics.count("vector_retry_total", 1.0, "type" to item.type.token, "status" to "failed")
                logger.warn("Vector retry for $label failed (attempt $attempt): ${e.message}")
            }
        }
    }

    /** Stored for the index before the row goes, so it is never in neither place. The indexer looks at the record, its owner's consent and keys. */
    private suspend fun handOver(item: PendingVectorItem) {
        val event = when (item.type) {
            PendingVectorType.CONVERSATION -> item.conversationId?.let { IndexEvent.savedExchange(item.customerId, it, item.key, index.now()) }
            PendingVectorType.MEMORY -> IndexEvent.saved(item.customerId, IndexKind.MEMORY, item.key, index.now())
            PendingVectorType.NOTE -> null
        }
        event?.let { index.request(it) }
        vectorSyncPendingRepository.clear(item.customerId, item.type, item.key)
        Metrics.count("vector_retry_total", 1.0, "type" to item.type.token, "status" to "handed_over")
    }

    companion object {
        private const val SWEEP_INTERVAL_SECONDS = 60L
        private const val BATCH_SIZE = 25
        const val MAX_ATTEMPTS = 8

        // Wait before the attempt after [attempt]: 1 min, 5 min, 30 min, then 2 h.
        private val BACKOFF_SECONDS = listOf(60L, 300L, 1800L, 7200L)

        fun retryDelaySeconds(attempt: Int): Long = BACKOFF_SECONDS[(attempt - 1).coerceIn(0, BACKOFF_SECONDS.lastIndex)]

        /** The longest a refusal can postpone a retry: a monthly cap resets within a month. */
        private val MAX_LIMIT_WAIT: Duration = Duration.ofDays(32)

        /**
         * When to retry an embed refused until [resetsAt] (a FREE cap's reset): at the reset,
         * but never sooner than the first backoff from [now] (the servers' clocks may disagree
         * about the reset, and a reset already past must not loop) and never later than
         * [MAX_LIMIT_WAIT].
         */
        fun limitRetryAt(resetsAt: Instant, now: Instant): Instant =
            resetsAt.coerceIn(now.plusSeconds(BACKOFF_SECONDS.first()), now.plus(MAX_LIMIT_WAIT))
    }
}
