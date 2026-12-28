package com.genflowly.service

import com.genflowly.config.AppConfig
import com.genflowly.di.AppScope
import com.genflowly.messages.refusal
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.UsageCategory
import com.genflowly.models.api.DeveloperApiKeyCreatedResponse
import com.genflowly.models.api.DeveloperApiKeySummary
import com.genflowly.observability.Metrics
import com.genflowly.repository.DeveloperApiKeyRepository
import com.genflowly.repository.UsageRollupRepository
import io.ktor.server.application.ApplicationCall
import com.genflowly.utils.DEVELOPER_API_ROUTES
import com.genflowly.utils.developerApiRouteAllowed
import io.ktor.util.AttributeKey
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.slf4j.LoggerFactory

/** Set on a call whose bearer was a developer API key past its expiry, for the 401's message code. */
val DEVELOPER_API_KEY_EXPIRED = AttributeKey<Unit>("DeveloperApiKeyExpired")

/** What a presented developer API key is: a customer's live key, an expired one, or nothing. */
sealed interface DeveloperApiKeyCheck {
    data class Accepted(val principal: ApiKeyPrincipal) : DeveloperApiKeyCheck
    data object Expired : DeveloperApiKeyCheck
    data object Rejected : DeveloperApiKeyCheck
}

/**
 * Developer API keys: an alternative to Auth0 JWTs for programmatic access, on the routes that
 * opt in (never the Mac app's, the credential routes or admin).
 *
 * Format: "gfy_" + 40 random base62 chars, shown to the user exactly once.
 * Storage: partition key is the SHA-256 hash of the full key (for O(1) auth lookup); the key
 * itself is never stored. A key works until its expiresAt, [AppConfig.developerApiKeyTtlDays]
 * after it was made; a key from before expiry gets one the first time it is used.
 */
class DeveloperApiKeyService(
    private val developerApiKeyRepository: DeveloperApiKeyRepository,
    private val appConfig: AppConfig,
    private val appScope: AppScope,
    private val usageRollupRepository: UsageRollupRepository,
    private val clock: Clock = Clock.systemUTC()
) {
    private val logger = LoggerFactory.getLogger("DeveloperApiKeyService")
    private val secureRandom = SecureRandom()
    private val ttl: Duration = Duration.ofDays(
        appConfig.developerApiKeyTtlDays.takeIf { it > 0 } ?: AppConfig.DEFAULT_DEVELOPER_API_KEY_TTL_DAYS
    )
    /** Keys from before expiry this process has already given one, so each is reported once. */
    private val expiryGiven: MutableSet<String> = ConcurrentHashMap.newKeySet()

    companion object {
        const val KEY_PREFIX = "gfy_"
        private const val KEY_RANDOM_LENGTH = 40
        private const val DISPLAY_PREFIX_LENGTH = 12
        private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
        /** "Last 30 days" = today (UTC) and the 29 days before it, matching the usage pages' preset. */
        private const val RECENT_WINDOW_DAYS = 30L
    }

    suspend fun createKey(customerId: String, name: String): DeveloperApiKeyCreatedResponse {
        val apiKey = KEY_PREFIX + buildString {
            repeat(KEY_RANDOM_LENGTH) { append(ALPHABET[secureRandom.nextInt(ALPHABET.length)]) }
        }
        val keyId = UUID.randomUUID().toString()
        val prefix = apiKey.take(DISPLAY_PREFIX_LENGTH)
        val now = clock.instant()
        val expiresAt = now.plus(ttl).toString()

        developerApiKeyRepository.saveDeveloperApiKey(
            keyHash = sha256(apiKey),
            keyId = keyId,
            customerId = customerId,
            name = name,
            prefix = prefix,
            expiresAt = expiresAt
        )

        logger.info("Created developer API key {} for customer {}", keyId, customerId)

        return DeveloperApiKeyCreatedResponse(
            keyId = keyId,
            name = name,
            apiKey = apiKey,
            prefix = prefix,
            createdAt = now.toString(),
            expiresAt = expiresAt
        )
    }

    /**
     * The customer's keys with what each one has cost: the last 30 days from
     * the dated rollup rows (one bounded query), all time from the undated
     * per-key total rows (one prefix query). If usage can't be read the
     * usage fields stay null rather than claiming zero.
     */
    suspend fun listKeys(customerId: String): List<DeveloperApiKeySummary> {
        val items = developerApiKeyRepository.queryDeveloperApiKeysByCustomer(customerId)
        if (items.isEmpty()) return emptyList()

        val usage = try {
            val today = LocalDate.now(clock)
            val from = today.minusDays(RECENT_WINDOW_DAYS - 1).toString()
            val recent = usageRollupRepository.queryRange(customerId, from, today.toString())
                .filter { it.category == UsageCategory.DEVELOPER }
                .groupBy { it.dim3 }
                .mapValues { (_, rows) ->
                    rows.sumOf { it.metrics["requestCount"] ?: 0.0 }.toLong() to rows.sumOf { it.metrics["costUsd"] ?: 0.0 }
                }
            recent to usageRollupRepository.queryDeveloperKeyTotals(customerId)
        } catch (e: Exception) {
            logger.warn("Failed to read developer API key usage for customer {}", customerId, e)
            null
        }

        return items.map { item ->
            val keyId = item["keyId"]?.s() ?: ""
            val recent = usage?.first?.get(keyId)
            val allTime = usage?.second?.get(keyId)
            DeveloperApiKeySummary(
                keyId = keyId,
                name = item["name"]?.s() ?: "",
                prefix = item["prefix"]?.s() ?: "",
                createdAt = item["createdAt"]?.s(),
                lastUsedAt = item["lastUsedAt"]?.s(),
                expiresAt = item[DeveloperApiKeyRepository.EXPIRES_AT]?.s(),
                requests30d = usage?.let { recent?.first ?: 0L },
                costUsd30d = usage?.let { recent?.second ?: 0.0 },
                requestsAllTime = usage?.let { allTime?.requestCount ?: 0L },
                costUsdAllTime = usage?.let { allTime?.costUsd ?: 0.0 }
            )
        }
    }

    /**
     * Deletes the key with the given keyId, verifying it belongs to [customerId].
     * @return true if a key was deleted, false if no such key exists for this customer
     */
    suspend fun revokeKey(customerId: String, keyId: String): Boolean {
        val item = developerApiKeyRepository.queryDeveloperApiKeysByCustomer(customerId)
            .firstOrNull { it["keyId"]?.s() == keyId }
            ?: return false

        val keyHash = item["keyHash"]?.s() ?: return false
        developerApiKeyRepository.deleteDeveloperApiKey(keyHash)
        logger.info("Revoked developer API key {} for customer {}", keyId, customerId)
        return true
    }

    /**
     * Resolves an API key presented as a bearer token to the principal it
     * stands for: the customer, and which of their keys it is.
     * @return the principal, or null if the key is unknown, revoked or expired
     */
    suspend fun authenticate(apiKey: String): ApiKeyPrincipal? =
        (check(apiKey) as? DeveloperApiKeyCheck.Accepted)?.principal

    /**
     * What [apiKey] is: a customer's live key, one past its expiresAt, or nothing (unknown,
     * revoked, not a key, or the lookup failed). A key without expiresAt is from before
     * expiry: it is accepted and given one, [ttl] from now, reported once per process.
     */
    suspend fun check(apiKey: String): DeveloperApiKeyCheck {
        if (!apiKey.startsWith(KEY_PREFIX)) return DeveloperApiKeyCheck.Rejected

        return try {
            val keyHash = sha256(apiKey)
            val item = developerApiKeyRepository.getDeveloperApiKeyByHash(keyHash) ?: return DeveloperApiKeyCheck.Rejected
            if (item["revoked"]?.bool() == true) return DeveloperApiKeyCheck.Rejected

            val customerId = item["customerId"]?.s() ?: return DeveloperApiKeyCheck.Rejected
            val keyId = item["keyId"]?.s()
            val now = clock.instant()
            val expiresAt = item[DeveloperApiKeyRepository.EXPIRES_AT]?.s()
            if (expiresAt == null) {
                giveExpiry(keyHash, keyId, now)
            } else {
                val expiry = runCatching { Instant.parse(expiresAt) }.getOrNull()
                if (expiry == null || !now.isBefore(expiry)) {
                    Metrics.count("developer_api_key_auth_total", 1.0, "status" to "expired")
                    return DeveloperApiKeyCheck.Expired
                }
            }

            // Best-effort usage tracking; must not block or fail the request
            appScope.launch {
                developerApiKeyRepository.updateDeveloperApiKeyLastUsed(keyHash)
            }

            DeveloperApiKeyCheck.Accepted(ApiKeyPrincipal(customerId = customerId, keyId = keyId))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Fail closed: any lookup error means the key is not accepted. One the database didn't answer is 503, not a wrong key.
            e.refusal()?.let { throw it }
            logger.error("Developer API key lookup failed", e)
            DeveloperApiKeyCheck.Rejected
        }
    }

    private fun giveExpiry(keyHash: String, keyId: String?, now: Instant) {
        if (!expiryGiven.add(keyHash)) return
        val expiresAt = now.plus(ttl).toString()
        logger.warn("Developer API key {} had no expiry; it now expires at {}", keyId, expiresAt)
        appScope.launch {
            runCatching { developerApiKeyRepository.setExpiryIfAbsent(keyHash, expiresAt) }
                .onFailure {
                    expiryGiven.remove(keyHash)
                    logger.warn("Developer API key {} expiry not written ({})", keyId, it.javaClass.simpleName)
                }
        }
    }

    private fun sha256(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }
}

/**
 * The "apiKey" provider's answer for [token]: the key's principal, or null. A route outside
 * [DEVELOPER_API_ROUTES] never takes a key, so the key isn't even looked up there. An expired
 * key also marks the call ([DEVELOPER_API_KEY_EXPIRED]) so the 401 carries KEY_DEVELOPER_EXPIRED.
 */
suspend fun ApplicationCall.developerApiKeyPrincipal(service: DeveloperApiKeyService, token: String): ApiKeyPrincipal? {
    if (!developerApiRouteAllowed()) {
        Metrics.count("developer_api_key_auth_total", 1.0, "status" to "route_refused")
        return null
    }
    return when (val result = service.check(token)) {
        is DeveloperApiKeyCheck.Accepted -> result.principal
        DeveloperApiKeyCheck.Expired -> {
            attributes.put(DEVELOPER_API_KEY_EXPIRED, Unit)
            null
        }
        DeveloperApiKeyCheck.Rejected -> null
    }
}
