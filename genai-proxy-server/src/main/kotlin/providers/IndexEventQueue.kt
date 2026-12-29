package com.genflowly.providers

import com.genflowly.models.IndexEvent
import com.genflowly.observability.Metrics
import java.time.Duration
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.slf4j.LoggerFactory
import software.amazon.awssdk.core.exception.SdkException
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.sqs.SqsClient
import software.amazon.awssdk.services.sqs.model.SendMessageBatchRequest
import software.amazon.awssdk.services.sqs.model.SendMessageBatchRequestEntry

/**
 * The index-events queue. A message holds ids only; its group is the customer's id, so one with many events holds up nobody
 * else's. After a failure nothing is tried for [AWAY]: a queue that is away costs one wait, not one for each event.
 */
class IndexEventQueue(
    private val sqs: SqsClient,
    private val queueUrl: String,
    private val nanoTime: () -> Long = System::nanoTime,
) {
    private val logger = LoggerFactory.getLogger(IndexEventQueue::class.java)

    @Volatile
    private var awaySince: Long? = null

    /** Sends [events]; answers those the queue didn't take. Never throws but for cancellation. */
    suspend fun send(events: List<IndexEvent>): List<IndexEvent> =
        events.chunked(MAX_BATCH).flatMap { batch -> withContext(Dispatchers.IO) { sendBatch(batch) } }

    private fun sendBatch(batch: List<IndexEvent>): List<IndexEvent> {
        val away = awaySince
        val left = if (away != null && nanoTime() - away < AWAY.toNanos()) batch else try {
            val entries = batch.mapIndexed { i, event ->
                SendMessageBatchRequestEntry.builder().id("$i").messageBody(event.toJson()).messageGroupId(event.customerId).build()
            }
            val failed = sqs.sendMessageBatch(SendMessageBatchRequest.builder().queueUrl(queueUrl).entries(entries).build()).failed()
            awaySince = null
            if (failed.isNotEmpty()) logger.warn("The index-events queue refused {} event(s): {}", failed.size, failed.map { it.code() }.distinct())
            failed.mapNotNull { batch.getOrNull(it.id().toInt()) }
        } catch (e: SdkException) {
            awaySince = nanoTime()
            logger.warn("The index-events queue can't be reached: {}", e.javaClass.simpleName)
            batch
        }
        count(batch.size - left.size, "sent")
        count(left.size, "not_sent")
        return left
    }

    private fun count(events: Int, status: String) {
        if (events > 0) Metrics.count("index_event_total", events.toDouble(), "status" to status)
    }

    companion object {
        private const val MAX_BATCH = 10
        val AWAY: Duration = Duration.ofSeconds(30)

        fun client(region: String): SqsClient = SqsClient.builder()
            .region(Region.of(region))
            .overrideConfiguration { it.apiCallAttemptTimeout(Duration.ofSeconds(3)).apiCallTimeout(Duration.ofSeconds(8)) }
            .build()
    }
}
