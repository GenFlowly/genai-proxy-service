package com.genflowly.service

import mu.KotlinLogging
import java.util.concurrent.ConcurrentHashMap

private val logger = KotlinLogging.logger {}

/** Which code runs a turn; also the `path` label of `generation_total`. */
enum class GenerationPath(val label: String) { KOTLIN("kotlin"), ENGINE("engine") }

/**
 * The per-account switch between the Kotlin turn path (GenerationOrchestrator)
 * and the engine's (EngineTurnRelay), I-9 phase 1. In order:
 *
 * 1. the account's own setting (EnginePathRepository), true or false, wins;
 * 2. else an account on the allow-list (ENGINE_PATH_ACCOUNTS) takes the engine path;
 * 3. else the global flag (ENGINE_PATH_ALL) decides; off by default.
 *
 * The account setting is read once per [cacheMillis], so flipping it back
 * takes effect within that time, without a deploy. A failed read counts as
 * no setting.
 */
class EnginePathSwitch(
    private val accountSetting: suspend (customerId: String) -> Boolean?,
    accounts: Set<String>,
    private val everyone: Boolean,
    private val cacheMillis: Long = DEFAULT_CACHE_MILLIS,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val accounts = accounts.map { it.lowercase() }.toSet()
    private val cache = ConcurrentHashMap<String, Pair<Long, Boolean?>>()

    suspend fun pathFor(customerId: String): GenerationPath {
        val own = cachedSetting(customerId)
        val engine = own ?: (customerId.lowercase() in accounts || everyone)
        return if (engine) GenerationPath.ENGINE else GenerationPath.KOTLIN
    }

    private suspend fun cachedSetting(customerId: String): Boolean? {
        val at = now()
        cache[customerId]?.let { (readAt, value) -> if (at - readAt < cacheMillis) return value }
        val value = try {
            accountSetting(customerId)
        } catch (e: Exception) {
            logger.warn { "Engine path: could not read the setting of $customerId (${e.javaClass.simpleName})" }
            null
        }
        cache[customerId] = at to value
        return value
    }

    companion object {
        const val DEFAULT_CACHE_MILLIS = 30_000L

        /** Everyone on the Kotlin path: tests and stacks without the switch. */
        val OFF = EnginePathSwitch({ false }, emptySet(), everyone = false)
    }
}
