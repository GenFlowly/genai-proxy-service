package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexEventType
import com.genflowly.models.IndexKind
import com.genflowly.observability.Metrics
import com.genflowly.providers.IndexEventQueue
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.slf4j.LoggerFactory
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem

/**
 * What [com.genflowly.config.IndexedWrites] saw and [IndexEvents] still has to send. A save leaves its event here and goes
 * on: nothing waits for the queue. Kept in memory, at most [CAPACITY]; where the index doesn't embed what is saved ([on],
 * from [EmbeddingPath]) nothing is.
 */
class IndexSaves(val on: Boolean) {
    private val waiting = Channel<IndexEvent>(CAPACITY)

    fun add(event: IndexEvent) {
        if (on && waiting.trySend(event).isFailure) lost(1)
    }

    internal suspend fun next(): IndexEvent = waiting.receive()

    /** Up to [most] of what waits now. */
    internal fun more(most: Int): List<IndexEvent> = generateSequence { waiting.tryReceive().getOrNull() }.take(most).toList()

    internal fun lost(events: Int) = Metrics.count("index_event_total", events.toDouble(), "status" to "lost")

    private companion object {
        const val CAPACITY = 50_000
    }
}

/**
 * Tells the index what changed. The record is always written first, and the indexer reads it, so an event is right whenever
 * it comes: a save that is told of after its item's deletion finds no record and removes what is left of it.
 *
 * Two ways lead to the queue. A save's event waits in memory ([IndexSaves]); one the queue doesn't take is stored as a job,
 * so all that can be lost is what a server had in memory as it was killed, and the item's next save repairs that. Whatever
 * takes something away, or is said only once, is stored as a job before it is sent ([request], [deleting]), and
 * [PurgeJobWorker] sends it until the queue has it.
 */
class IndexEvents(
    private val saves: IndexSaves,
    /** Null where the stage has no index: nothing is stored or sent. */
    private val queue: IndexEventQueue?,
    private val jobs: PurgeJobRepository,
    private val appScope: AppScope,
    /** Whether the customer has still to say if items of another model are embedded again ([OlderItems.undecided]). */
    private val undecided: suspend (String) -> Boolean = { false },
    /**
     * Whether a run that writes this reply (owner, conversation, reply) hasn't ended. Its entry in the conversation goes only
     * once the reply is stored, or never will be.
     */
    private val beingWritten: suspend (String, String, String) -> Boolean = { _, _, _ -> false },
    private val clock: () -> Instant = Instant::now,
) : PurgeJobHandler {
    private val logger = LoggerFactory.getLogger(IndexEvents::class.java)

    val on: Boolean get() = queue != null

    fun start() {
        if (queue == null) return logger.info("The stage has no index (INDEX_SET_UP, INDEX_EVENTS_QUEUE): it is told of nothing")
        appScope.launch {
            while (true) {
                val events = listOf(saves.next()) + saves.more(BATCH - 1)
                try {
                    sendSaved(events)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // Whatever it is, the next ones still go.
                    saves.lost(events.size)
                    logger.error("Events for the index failed", e)
                }
            }
        }
    }

    /** Sends what waits in memory, for a server that stops; gives up after [STOP_WITHIN]. */
    suspend fun flush() {
        if (queue == null) return
        withTimeoutOrNull(STOP_WITHIN.toMillis()) {
            while (true) saves.more(BATCH).ifEmpty { return@withTimeoutOrNull }.let { sendSaved(it) }
        }
    }

    internal suspend fun sendSaved(events: List<IndexEvent>) {
        val queue = queue ?: return
        val latest = events.associateBy { it.customerId to it.subject }.values
        val (once, saved) = latest.partition { it.type != IndexEventType.UPSERT }
        for (event in once) keeping(event) { request(event) }
        for (event in queue.send(saved)) keeping(event) { store(event, dueIn = RETRY_IN) }
    }

    private suspend fun keeping(event: IndexEvent, keep: suspend () -> Unit) {
        try {
            keep()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            saves.lost(1)
            logger.error("An index event ({}) could be neither sent nor stored: {}", event.type.wire, e.javaClass.simpleName)
        }
    }

    /** Stores [event], then sends it. Throws when it can't be stored; whether it was sent by now is nobody's concern. */
    suspend fun request(event: IndexEvent) {
        if (on && event.isValid) send(store(event, dueIn = RETRY_IN), event)
    }

    /** [request] in one write with [together]: false, and nothing is stored or sent, when the condition of that doesn't hold. */
    suspend fun requestWith(event: IndexEvent, together: TransactWriteItem): Boolean {
        check(on && event.isValid) { "No index to ask" }
        val job = jobOf(event)
        if (!jobs.storeWith(job, clock().plus(RETRY_IN), together)) return false
        send(job, event)
        return true
    }

    /**
     * [delete]s an item and has the index drop it. The event is stored before anything is deleted, so a server that is killed
     * on the way leaves it to the sweep; answers whether [delete] did. One it refused is not told of.
     */
    suspend fun deleting(event: IndexEvent, delete: suspend () -> Boolean): Boolean {
        if (!on || !event.isValid) return delete()
        val job = store(event, dueIn = PurgeJobRunner.LEASE)
        val deleted = delete()
        if (deleted) send(job, event) else dropped(job)
        return deleted
    }

    /**
     * Says that a reply is being written elsewhere: when nobody calls [saved] with it, the sweep has the index look for it,
     * every half hour at least while its run goes on ([LONGEST_RUN] at most) and once after that.
     */
    fun expectReply(owner: suspend () -> String?, conversationId: String, replyId: String): ExpectedReply? {
        if (!saves.on || conversationId.isBlank() || replyId.isBlank()) return null
        val reply = ExpectedReply()
        reply.stored = appScope.launch {
            try {
                val event = IndexEvent.savedExchange(owner() ?: return@launch, conversationId, replyId, now())
                reply.event = event
                if (event.isValid) reply.job = store(event, dueIn = PurgeJobRunner.LEASE)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn("A reply in the making is not noted for the index: {}", e.javaClass.simpleName)
            }
        }
        return reply
    }

    fun saved(reply: ExpectedReply) {
        appScope.launch {
            reply.stored?.join()
            val event = reply.event ?: return@launch
            reply.job?.let { send(it, event) } ?: saves.add(event)
        }
    }

    class ExpectedReply {
        internal var stored: Job? = null
        @Volatile internal var event: IndexEvent? = null
        @Volatile internal var job: PurgeJob? = null
    }

    /**
     * One attempt of the sweep at a stored event. The queue being away is no error of the job's. On a stage whose index was
     * taken away, what would only add to it is dropped; what takes something out of it waits, because the index still has it.
     */
    override suspend fun run(job: PurgeJob): PurgeOutcome {
        val event = job.itemId?.let { IndexEvent.of(job.customerId, it, job.requestedAt) } ?: return PurgeOutcome.Done
        if (queue == null && !event.removes) return PurgeOutcome.Done
        if (withheld(event)) return PurgeOutcome.Done
        // Asked before the event goes: a reply that is stored in between is looked for again.
        val more = replyToCome(event)
        val left = queue?.send(listOf(event)) ?: listOf(event)
        val wait = Duration.ofSeconds(PurgeJobRunner.retryDelaySeconds(job.attempts))
        return when {
            left.isNotEmpty() -> PurgeOutcome.WaitUntil(clock().plus(wait))
            more -> PurgeOutcome.WaitUntil(clock().plus(minOf(wait, PurgeJobRunner.LEASE)))
            else -> PurgeOutcome.Done
        }
    }

    private suspend fun store(event: IndexEvent, dueIn: Duration): PurgeJob {
        val job = jobOf(event)
        jobs.store(job, dueAt = clock().plus(dueIn))
        return job
    }

    private fun jobOf(event: IndexEvent) = PurgeJob(PurgeJobType.INDEX_EVENT, event.customerId, event.subject, event.occurredAt)

    /** Sends the stored [event] now, so it needn't wait for the sweep; what fails here is left to that. */
    private suspend fun send(job: PurgeJob, event: IndexEvent) {
        val withheld = try {
            withheld(event)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return logger.warn("Whether {} may be sent can't be read: {}", event.type.wire, e.javaClass.simpleName)
        }
        if (withheld || queue?.send(listOf(event))?.isEmpty() == true) dropped(job)
    }

    /** `queue-missing` also queues what has vectors of another family, at the customer's cost: theirs to decide. */
    private suspend fun withheld(event: IndexEvent): Boolean = event.type == IndexEventType.QUEUE_MISSING && undecided(event.customerId)

    /** Longer than any run lasts, with all the answers it may wait for: a run still named after that never took itself out. */
    private suspend fun replyToCome(event: IndexEvent): Boolean {
        if (event.occurredAt.plus(LONGEST_RUN) < clock()) return false
        if (event.type != IndexEventType.UPSERT || event.kind != IndexKind.CONVERSATION) return false
        return beingWritten(event.customerId, event.parentKey ?: return false, event.itemKey ?: return false)
    }

    private suspend fun dropped(job: PurgeJob) {
        try {
            jobs.complete(job, clock())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.debug("Stored index event {} stays for the sweep: {}", job.type, e.javaClass.simpleName)
        }
    }

    fun now(): Instant = IndexEvent.microseconds(clock())

    fun deletedConversation(owner: String, conversationId: String) = IndexEvent.deletedConversation(owner, conversationId, now())

    fun deleted(owner: String, kind: IndexKind, itemKey: String) = IndexEvent.deleted(owner, kind, itemKey, now())

    fun deletedChatVectors(owner: String) = IndexEvent(IndexEventType.DELETE_VECTORS, owner, IndexKind.CONVERSATION, occurredAt = now())

    private companion object {
        const val BATCH = 100
        val LONGEST_RUN: Duration = Duration.ofDays(7)
        val RETRY_IN: Duration = Duration.ofMinutes(1)
        val STOP_WITHIN: Duration = Duration.ofSeconds(5)
    }
}

/** [delete]s [owner]'s item and has the index, where there is one, drop it ([IndexEvents.deleting]). */
suspend fun IndexEvents?.deleting(owner: String, kind: IndexKind, itemKey: String, delete: suspend () -> Boolean): Boolean =
    if (this == null) delete() else deleting(deleted(owner, kind, itemKey), delete)
