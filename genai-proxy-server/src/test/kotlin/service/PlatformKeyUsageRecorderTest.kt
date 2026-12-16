package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.AIVendor
import com.genflowly.repository.KeyUsageDelta
import com.genflowly.repository.SystemApiKeyUsageRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test

/** A generation on a platform key lands on that key's day, priced like a message. */
class PlatformKeyUsageRecorderTest {

    private val usage = mockk<SystemApiKeyUsageRepository>(relaxed = true)
    private val costs = mockk<CostCalculationService>()
    private val clock = Clock.fixed(Instant.parse("2026-12-16T23:59:59Z"), ZoneOffset.UTC)
    private val recorder = PlatformKeyUsageRecorder(usage, costs, AppScope(), clock)

    @Test
    fun `the tokens and their price are added to the key's UTC day`() = runBlocking {
        coEvery { costs.computeCostUsd(AIVendor.OPENAI, "gpt-5-mini", any()) } returns 0.0042

        recorder.record("SAK1", AIVendor.OPENAI, "gpt-5-mini", 1000, 200, 300, null).join()

        coVerify {
            usage.add("SAK1", "2026-12-16", KeyUsageDelta("gpt-5-mini", 1000, 200, 300, null, 0.0042))
        }
    }

    @Test
    fun `a failed write only logs`() = runBlocking {
        coEvery { costs.computeCostUsd(any(), any(), any()) } returns null
        coEvery { usage.add(any(), any(), any()) } throws IllegalStateException("ddb down")

        recorder.record("SAK1", AIVendor.OPENAI, "gpt-5-mini", 1, 1, null, null).join()
    }
}
