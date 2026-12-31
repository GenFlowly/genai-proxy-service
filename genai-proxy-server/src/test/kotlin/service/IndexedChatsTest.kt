package com.genflowly.service

import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexEventType
import com.genflowly.models.IndexKind
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertFailsWith
import kotlinx.coroutines.test.runTest

class IndexedChatsTest {
    private val event = IndexEvent(IndexEventType.DELETE_VECTORS, "CU1", IndexKind.CONVERSATION, occurredAt = Instant.parse("2026-12-31T10:00:00Z"))
    private val index = mockk<IndexEvents> { every { deletedChatVectors("CU1") } returns event }

    @Test
    fun `the index is asked to delete the customer's chat vectors, and a request that isn't stored fails`() = runTest {
        coEvery { index.request(event) } returns Unit andThenThrows IllegalStateException("throttled")

        IndexedChats(index).delete("CU1")
        coVerify(exactly = 1) { index.request(event) }

        assertFailsWith<IllegalStateException> { IndexedChats(index).delete("CU1") }
    }
}
