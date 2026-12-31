package com.genflowly.providers

import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexKind
import io.mockk.every
import io.mockk.mockk
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.core.exception.SdkClientException
import software.amazon.awssdk.services.sqs.SqsClient
import software.amazon.awssdk.services.sqs.model.BatchResultErrorEntry
import software.amazon.awssdk.services.sqs.model.SendMessageBatchRequest
import software.amazon.awssdk.services.sqs.model.SendMessageBatchResponse

class IndexEventQueueTest {
    private val calls = mutableListOf<SendMessageBatchRequest>()
    private var answer: () -> SendMessageBatchResponse = { SendMessageBatchResponse.builder().build() }
    private var nanos = 0L
    private val sqs = mockk<SqsClient> {
        every { sendMessageBatch(any<SendMessageBatchRequest>()) } answers { calls += firstArg<SendMessageBatchRequest>(); answer() }
    }
    private val queue = IndexEventQueue(sqs, "https://queue") { nanos }
    private fun event(n: Int) = IndexEvent.saved("CU-$n", IndexKind.PART, "p$n", Instant.EPOCH)

    @Test
    fun `events go ten at a time, each in its customer's group`() = runTest {
        val events = (1..23).map(::event)

        assertEquals(emptyList(), queue.send(events))

        assertEquals(listOf(10, 10, 3), calls.map { it.entries().size })
        assertEquals(events.map { it.customerId to it.toJson() }, calls.flatMap { it.entries() }.map { it.messageGroupId() to it.messageBody() })
        assertEquals(setOf("https://queue"), calls.map { it.queueUrl() }.toSet())
    }

    @Test
    fun `what the queue refuses comes back, and only that`() = runTest {
        answer = { SendMessageBatchResponse.builder().failed(BatchResultErrorEntry.builder().id("1").code("InternalError").build()).build() }

        assertEquals(listOf(event(2)), queue.send(listOf(event(1), event(2), event(3))))
    }

    @Test
    fun `a queue that is away costs one call, until it is asked again`() = runTest {
        answer = { throw SdkClientException.create("no route") }
        val events = (1..30).map(::event)

        assertEquals(events, queue.send(events))
        assertEquals(1, calls.size)

        answer = { SendMessageBatchResponse.builder().build() }
        nanos = IndexEventQueue.AWAY.toNanos() - 1
        assertEquals(1, queue.send(listOf(event(1))).size)
        assertEquals(1, calls.size)
        nanos++
        assertEquals(0, queue.send(listOf(event(1))).size)
        assertEquals(0, queue.send(listOf(event(1))).size)
    }
}
