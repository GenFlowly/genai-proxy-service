package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProfileEmailPage
import com.genflowly.repository.ProfileEmailRow
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ProvisionedThroughputExceededException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class ProfileEmailLowerBackfillTest {

    private val profiles = mockk<CustomerProfileRepository>()
    private val appScope = AppScope()
    private val backfill = ProfileEmailLowerBackfill(profiles, appScope)

    private val secondPageKey = mapOf("sub" to AttributeValue.builder().s("auth0|b").build())

    private fun twoPages() {
        coEvery { profiles.scanProfilesWithoutEmailLower(null) } returns ProfileEmailPage(
            rows = listOf(
                ProfileEmailRow("auth0|a", "REACT_APP", "  Ada@Example.COM "),
                ProfileEmailRow("auth0|b", "REACT_APP", ""),
            ),
            nextKey = secondPageKey
        )
        coEvery { profiles.scanProfilesWithoutEmailLower(secondPageKey) } returns ProfileEmailPage(
            rows = listOf(
                ProfileEmailRow("auth0|c", "ADMIN_PANEL", "grace@example.com"),
                ProfileEmailRow("auth0|d", "REACT_APP", "raced@example.com"),
            ),
            nextKey = null
        )
    }

    @Test
    fun `a finished backfill reads only the marker`() = runTest {
        coEvery { profiles.isEmailLowerBackfillDone() } returns true

        assertEquals(ProfileEmailLowerBackfill.Result(alreadyDone = true), backfill.run())

        coVerify(exactly = 0) { profiles.scanProfilesWithoutEmailLower(any()) }
        coVerify(exactly = 0) { profiles.setEmailLower(any(), any(), any()) }
        coVerify(exactly = 0) { profiles.markEmailLowerBackfillDone(any()) }
    }

    @Test
    fun `every page is read, non-blank emails get their lowercase form, then the marker is written`() = runTest {
        coEvery { profiles.isEmailLowerBackfillDone() } returns false
        twoPages()
        coEvery { profiles.setEmailLower(any(), any(), any()) } returns true
        coEvery { profiles.setEmailLower("auth0|d", "REACT_APP", "raced@example.com") } returns false
        coEvery { profiles.markEmailLowerBackfillDone(any()) } returns Unit

        val result = backfill.run()

        assertEquals(ProfileEmailLowerBackfill.Result(alreadyDone = false, scanned = 4, updated = 2), result)
        coVerify { profiles.setEmailLower("auth0|a", "REACT_APP", "ada@example.com") }
        coVerify { profiles.setEmailLower("auth0|c", "ADMIN_PANEL", "grace@example.com") }
        coVerify(exactly = 0) { profiles.setEmailLower("auth0|b", any(), any()) }
        coVerify(exactly = 1) { profiles.markEmailLowerBackfillDone(2) }
    }

    @Test
    fun `a failure leaves the marker unwritten so the next boot retries`() = runTest {
        coEvery { profiles.isEmailLowerBackfillDone() } returns false
        twoPages()
        coEvery { profiles.setEmailLower(any(), any(), any()) } returns true
        coEvery { profiles.setEmailLower("auth0|c", any(), any()) } throws
            ProvisionedThroughputExceededException.builder().message("slow down").build()

        assertFailsWith<ProvisionedThroughputExceededException> { backfill.run() }

        coVerify(exactly = 0) { profiles.markEmailLowerBackfillDone(any()) }
    }

    @Test
    fun `start runs in the background and swallows a failure`() = runTest {
        coEvery { profiles.isEmailLowerBackfillDone() } throws IllegalStateException("table missing")

        val job = backfill.start()
        job.join()

        assertTrue(job.isCompleted)
        assertTrue(!job.isCancelled)
        appScope.shutdown()
    }
}
