package com.genflowly.repository

import com.genflowly.providers.S3Provider
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import mu.KotlinLogging
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

/** A reply's step texts live at customers/<author>/activity/<conversation>/<message>.json. */
class ActivityDetailRepositoryTest {

    private val s3 = mockk<S3Provider>(relaxed = true)
    private val repo = ActivityDetailRepository(s3, KotlinLogging.logger {})
    private val record = Json.parseToJsonElement("""{"v":1,"steps":{"N:1":{"prompt":"Q?"}}}""").jsonObject

    init {
        every { s3.isConfigured } returns true
    }

    @Test
    fun `a record is stored and read back under the author's conversation prefix`() = runTest {
        coEvery { s3.getText("customers/CU1/activity/conv-1/msg-1.json") } returns record.toString()

        repo.save("CU1", "conv-1", "msg-1", record)

        coVerify { s3.putText("customers/CU1/activity/conv-1/msg-1.json", record.toString(), any()) }
        assertEquals(record, repo.get("CU1", "conv-1", "msg-1"))
        assertEquals("customers/CU1/activity/conv-1/", ActivityDetailRepository.conversationPrefix("CU1", "conv-1"))
    }

    @Test
    fun `ids that could widen a key, or a bucket that isn't set, touch nothing`() = runTest {
        assertFalse(repo.save("CU1", "conv-1", "../msg", record))
        assertNull(repo.get("CU1", "conv/1", "msg-1"))
        assertNull(ActivityDetailRepository.conversationPrefix("CU1", ""))

        every { s3.isConfigured } returns false
        assertFalse(repo.save("CU1", "conv-1", "msg-1", record))

        coVerify(exactly = 0) { s3.putText(any(), any(), any()) }
        coVerify(exactly = 0) { s3.getText(any()) }
    }

    @Test
    fun `no record, or one that doesn't parse, reads as none`() = runTest {
        coEvery { s3.getText(any()) } returns null
        assertNull(repo.get("CU1", "conv-1", "msg-1"))

        coEvery { s3.getText(any()) } returns "not json {"
        assertNull(repo.get("CU1", "conv-1", "msg-1"))
    }
}
