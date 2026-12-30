package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.providers.VectorEncodeException
import com.genflowly.repository.PendingVectorItem
import com.genflowly.repository.PendingVectorType
import com.genflowly.repository.VectorSyncPendingRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.coVerifyOrder
import io.mockk.every
import io.mockk.mockk
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The vector retry sweep: a due row is claimed before it runs, a stored (or
 * vanished) record's row is deleted, a failure leaves the row for the next
 * backed-off attempt, a FREE cap refusal waits for the cap's reset, and
 * permanent failures or the attempts cap stop retrying while keeping the row
 * (so the record stays keyword-findable).
 */
class VectorRetryServiceTest {

    private val pending = mockk<VectorSyncPendingRepository>(relaxed = true)
    private val conversations = mockk<ConversationIndexingService>()
    private val memories = mockk<MemoryExtractionService>()
    private val index = mockk<IndexEvents> { every { now() } returns Instant.parse("2026-12-29T10:00:00Z") }
    private val service = service(byTheIndex = false)
    private fun service(byTheIndex: Boolean) = VectorRetryService(pending, conversations, memories, AppScope(), EmbeddingPath(byTheIndex), index)

    private val exchange = PendingVectorItem(
        customerId = "CU1", type = PendingVectorType.CONVERSATION, key = "MSG2",
        conversationId = "CONV1", pendingSince = "t0", attempts = 0, dueAt = "t1"
    )
    private val memory = exchange.copy(type = PendingVectorType.MEMORY, key = "MEM#a", conversationId = null)

    private fun due(item: PendingVectorItem, attempt: Int?) {
        coEvery { pending.dueRetries(any(), any()) } returns listOf(item)
        coEvery { pending.startAttempt(item, any()) } returns attempt
    }

    @Test
    fun `what waits when the index takes over goes to it, and its row only once it is stored there`() = runTest {
        for ((item, told) in listOf(exchange to "upsert|conversation|CONV1|MSG2", memory to "upsert|memory||MEM#a")) {
            due(item, attempt = 1)
            coEvery { index.request(any()) } throws IllegalStateException("table away")
            service(byTheIndex = true).processDueRetries()
            coVerify(exactly = 0) { pending.clear(any(), item.type, any()) }

            coEvery { index.request(any()) } returns Unit
            service(byTheIndex = true).processDueRetries()
            coVerifyOrder {
                index.request(match { it.customerId == "CU1" && it.subject == told })
                pending.clear("CU1", item.type, item.key)
            }
        }
        // Neither [conversations] nor [memories] knows of a call: nothing was embedded into the collections.
    }

    @Test
    fun `a stored exchange drops its row`() = runTest {
        due(exchange, attempt = 1)
        coEvery { conversations.retryExchange("CU1", "CONV1", "MSG2") } returns true

        service.processDueRetries()

        coVerify { pending.clear("CU1", PendingVectorType.CONVERSATION, "MSG2") }
        coVerify(exactly = 0) { pending.stopRetrying(any()) }
    }

    @Test
    fun `a record that no longer exists drops its row`() = runTest {
        due(memory, attempt = 1)
        coEvery { memories.retryMemoryVector("CU1", "MEM#a") } returns false

        service.processDueRetries()

        coVerify { pending.clear("CU1", PendingVectorType.MEMORY, "MEM#a") }
    }

    @Test
    fun `a failed retry keeps the row for the next attempt`() = runTest {
        due(memory, attempt = 3)
        coEvery { memories.retryMemoryVector(any(), any()) } throws VectorEncodeException(500, "zilliz down")

        service.processDueRetries()

        coVerify(exactly = 0) { pending.clear(any(), any(), any()) }
        coVerify(exactly = 0) { pending.stopRetrying(any()) }
    }

    @Test
    fun `a permanent failure stops retrying but keeps the row`() = runTest {
        due(exchange, attempt = 1)
        coEvery { conversations.retryExchange(any(), any(), any()) } throws VectorEncodeException(409, "No vector DB")

        service.processDueRetries()

        coVerify { pending.stopRetrying(exchange) }
        coVerify(exactly = 0) { pending.clear(any(), any(), any()) }
    }

    @Test
    fun `the last attempt's failure stops retrying`() = runTest {
        due(exchange, attempt = VectorRetryService.MAX_ATTEMPTS)
        coEvery { conversations.retryExchange(any(), any(), any()) } throws IllegalStateException("timeout")

        service.processDueRetries()

        coVerify { pending.stopRetrying(exchange) }
    }

    @Test
    fun `a row claimed or stored meanwhile is skipped`() = runTest {
        due(exchange, attempt = null)

        service.processDueRetries()

        coVerify(exactly = 0) { conversations.retryExchange(any(), any(), any()) }
    }

    @Test
    fun `the next attempt is pushed out by the backoff`() = runTest {
        due(exchange.copy(attempts = 2), attempt = 3)
        coEvery { conversations.retryExchange(any(), any(), any()) } returns true

        service.processDueRetries()

        coVerify { pending.startAttempt(any(), 1800L) }
    }

    @Test
    fun `an embed refused at a FREE cap waits for the reset, and the retry after it stores the record`() = runTest {
        val resetsAt = Instant.now().plus(Duration.ofHours(5))
        due(memory, attempt = 1)
        coEvery { memories.retryMemoryVector("CU1", "MEM#a") } throws
            VectorEncodeException(429, "encode-memory failed: 429 LIMIT_REACHED", retryAt = resetsAt)

        service.processDueRetries()

        coVerify { pending.rescheduleRetry(memory, resetsAt) }
        coVerify(exactly = 0) { pending.stopRetrying(any()) }
        coVerify(exactly = 0) { pending.clear(any(), any(), any()) }

        val afterReset = memory.copy(attempts = 1, dueAt = resetsAt.toString())
        due(afterReset, attempt = 2)
        coEvery { memories.retryMemoryVector("CU1", "MEM#a") } returns true

        service.processDueRetries()

        coVerify { pending.clear("CU1", PendingVectorType.MEMORY, "MEM#a") }
    }

    @Test
    fun `a cap refusal on the last attempt stops retrying`() = runTest {
        due(exchange, attempt = VectorRetryService.MAX_ATTEMPTS)
        coEvery { conversations.retryExchange(any(), any(), any()) } throws
            VectorEncodeException(429, "limit", retryAt = Instant.now().plusSeconds(3600))

        service.processDueRetries()

        coVerify { pending.stopRetrying(exchange) }
        coVerify(exactly = 0) { pending.rescheduleRetry(any(), any()) }
    }

    @Test
    fun `a reset waits at least the first backoff and at most 32 days`() {
        val now = Instant.parse("2026-12-16T23:59:30Z")
        assertEquals(Instant.parse("2026-12-17T00:00:00Z"), VectorRetryService.limitRetryAt(Instant.parse("2026-12-17T00:00:00Z"), now.minusSeconds(60)))
        assertEquals(now.plusSeconds(60), VectorRetryService.limitRetryAt(Instant.parse("2026-12-17T00:00:00Z"), now))
        assertEquals(now.plusSeconds(60), VectorRetryService.limitRetryAt(now.minusSeconds(3600), now))
        assertEquals(now.plus(Duration.ofDays(32)), VectorRetryService.limitRetryAt(now.plus(Duration.ofDays(400)), now))
    }

    @Test
    fun `backoff is 1 min, 5 min, 30 min, then 2 h`() {
        assertEquals(listOf(60L, 300L, 1800L, 7200L, 7200L), (1..5).map(VectorRetryService::retryDelaySeconds))
    }
}
