package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.AIVendor
import com.genflowly.repository.KeyUsageDelta
import com.genflowly.repository.SystemApiKeyUsageRepository
import java.time.Clock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * Adds a generation the proxy ran itself on a platform key (titles,
 * personas, memory extraction) to that key's SystemApiKeyUsage day, with
 * its cost from the same rate-card and catalog arithmetic as a message's.
 * Runs after the generation, in the background: never on the caller's path,
 * and a failed write only logs.
 */
class PlatformKeyUsageRecorder(
    private val usage: SystemApiKeyUsageRepository,
    private val costs: CostCalculationService,
    private val appScope: AppScope,
    private val clock: Clock = Clock.systemUTC(),
) {
    fun record(
        keyId: String,
        vendor: AIVendor,
        model: String,
        inputTokens: Int?,
        outputTokens: Int?,
        cacheReadTokens: Int?,
        cacheWriteTokens: Int?,
    ): Job = appScope.launch {
        try {
            val day = clock.instant().toString().substring(0, 10)
            val cost = costs.computeCostUsd(
                vendor, model,
                TokenUsageBreakdown(
                    inputTokens = inputTokens,
                    outputTokens = outputTokens,
                    cacheReadTokens = cacheReadTokens,
                    tokensWrittenToCache = cacheWriteTokens,
                )
            )
            usage.add(
                keyId, day,
                KeyUsageDelta(
                    model = model,
                    inputTokens = inputTokens?.toLong(),
                    outputTokens = outputTokens?.toLong(),
                    cacheReadTokens = cacheReadTokens?.toLong(),
                    cacheWriteTokens = cacheWriteTokens?.toLong(),
                    costUsd = cost,
                )
            )
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn { "Usage of platform key $keyId not recorded (${e.javaClass.simpleName})" }
        }
    }
}
