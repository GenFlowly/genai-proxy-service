package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.models.toProviderString
import com.genflowly.providers.KMSProvider
import com.genflowly.repository.SystemApiKeysRepository
import com.genflowly.repository.SystemVendorApiKeysRepository
import java.security.MessageDigest
import java.time.Clock
import kotlinx.coroutines.CancellationException
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.model.ResourceNotFoundException

private val logger = KotlinLogging.logger {}

/**
 * Copies the keys of the old SystemVendorApiKeys table into SystemApiKeys on
 * boot, before the key pool's first load: each as kind LLM, tier ANY,
 * ACTIVE (INVALID when the old row was flagged invalid), label
 * "<vendor>-01", with the same ciphertext (not encrypted again).
 *
 * Runs only while every LLM row of SystemApiKeys is a migrated one (none at
 * first): once an admin stores a key of their own, it never runs again.
 * Safe on every instance at once and on every boot: a migrated row's keyId
 * is derived from its vendor and each write is a conditional put, so a row
 * is written once, and a boot that failed halfway finishes on the next one.
 */
class SystemApiKeysMigration(
    private val keys: SystemApiKeysRepository,
    private val legacy: SystemVendorApiKeysRepository,
    private val kmsProvider: KMSProvider,
    private val clock: Clock = Clock.systemUTC(),
) {
    data class Result(val ran: Boolean, val copied: Int = 0, val alreadyThere: Int = 0)

    suspend fun run(): Result {
        val llmRows = keys.queryKindOrigins(SystemKeyKind.LLM)
        if (llmRows.any { (_, origin) -> origin != MIGRATED_FROM }) return Result(ran = false)
        val legacyKeys = try {
            legacy.scanKeys()
        } catch (e: ResourceNotFoundException) {
            logger.info { "SystemVendorApiKeys is gone; nothing to migrate" }
            return Result(ran = false)
        }
        val now = clock.instant().toString()
        var copied = 0
        for (old in legacyKeys) {
            val provider = AIVendor.of(old.aiVendor).toProviderString()
            val row = SystemApiKey(
                keyId = migratedKeyId(provider),
                kind = SystemKeyKind.LLM,
                aiVendor = provider,
                label = "$provider-01",
                keyLast4 = last4(old.encryptedKey, provider),
                encryptedKey = old.encryptedKey,
                tier = SystemKeyTier.ANY,
                status = if (old.isValid) SystemKeyStatus.ACTIVE else SystemKeyStatus.INVALID,
                invalidAt = if (old.isValid) null else now,
                invalidReason = if (old.isValid) null else "Flagged invalid in SystemVendorApiKeys before the move",
                migratedFrom = MIGRATED_FROM,
                createdAt = old.createdAt ?: now,
                createdBy = old.updatedBy ?: PlatformKeyPool.SYSTEM_ACTOR,
                updatedAt = now,
                updatedBy = PlatformKeyPool.SYSTEM_ACTOR,
            )
            if (keys.putIfAbsent(row)) copied++
        }
        val result = Result(ran = true, copied = copied, alreadyThere = legacyKeys.size - copied)
        if (copied > 0) logger.info { "Moved $copied key(s) from SystemVendorApiKeys into SystemApiKeys (${result.alreadyThere} there already)" }
        return result
    }

    /**
     * The last four characters the admin panel shows, read through the
     * secrets cache the pool loads the key with right after. Empty when the
     * key can't be decrypted; the row is copied all the same.
     */
    private suspend fun last4(encryptedKey: String, provider: String): String = try {
        kmsProvider.decrypt(encryptedKey).takeLast(4)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        logger.warn { "The $provider key from SystemVendorApiKeys could not be decrypted (${e.javaClass.simpleName}); copied without its last four" }
        ""
    }

    companion object {
        const val MIGRATED_FROM = "SystemVendorApiKeys"

        /** "SAK" + the first 12 hex characters of sha256("migrated#<provider>"): the same on every instance. */
        fun migratedKeyId(provider: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest("migrated#$provider".toByteArray())
            return SystemApiKeyService.KEY_ID_PREFIX + digest.joinToString("") { "%02x".format(it) }.take(12)
        }
    }
}
