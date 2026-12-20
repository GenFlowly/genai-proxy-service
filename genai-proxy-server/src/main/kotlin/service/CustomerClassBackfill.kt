package com.genflowly.service

import com.genflowly.config.AppConfig
import com.genflowly.di.AppScope
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import org.slf4j.LoggerFactory
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * Gives every CustomerProfile row written before customer classes its
 * class, once: BYOK when the customer stored any key of their own (an LLM
 * or embedding key, a vector DB connection or a web search key), else
 * PAYGO on FREE (PAID for an admin-panel account, whose generations are
 * the platform's). Onboarding classes new rows itself.
 *
 * Never moves a paying customer onto the platform's keys by mistake: a row
 * that already has a class is never written (the Scan skips it and every
 * update requires `attribute_not_exists(accountClass)`), and a customer
 * whose stored keys can't be read fails the run instead of reading as
 * keyless.
 *
 * Runs on boot in the background, as [Mode] says (CUSTOMER_CLASS_MIGRATION):
 * APPLY writes, DRY_RUN only counts what it would write, OFF does nothing.
 * Never runs while PAYGO is off ([paygoEnabled], PAYGO_ENABLED), whatever
 * the mode: classes don't apply then.
 * Reads the marker item first (one GetItem) and stops when it exists;
 * otherwise Scans CustomerProfile, allowed because it is a one-time job and
 * not a request path. Safe on every instance at once. A failure leaves the
 * marker unwritten, so the next boot resumes with the rows still unclassed.
 * Logs counts only.
 */
class CustomerClassBackfill(
    private val profiles: CustomerProfileRepository,
    private val credentials: CustomerCredentialsRepository,
    private val appScope: AppScope,
    private val mode: Mode = Mode.DRY_RUN,
    private val paygoEnabled: Boolean = false,
) {
    private val logger = LoggerFactory.getLogger(CustomerClassBackfill::class.java)

    enum class Mode {
        APPLY,
        DRY_RUN,
        OFF;

        companion object {
            /** "apply" and "off" as written; anything else, unset included, is a dry run. */
            fun of(value: String?): Mode = when (value?.trim()?.lowercase()) {
                "apply" -> APPLY
                "off" -> OFF
                else -> DRY_RUN
            }
        }
    }

    data class Result(
        val alreadyDone: Boolean,
        val scanned: Int = 0,
        val byok: Int = 0,
        val paygo: Int = 0,
        /** Rows without a customer id, or classed by someone else while the job ran. */
        val skipped: Int = 0,
    )

    fun start(): Job? {
        if (!paygoEnabled) {
            logger.warn("Customer class migration skipped: PAYGO is off")
            return null
        }
        if (mode == Mode.OFF) return null
        return appScope.launch {
            try {
                run()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn("Customer class migration failed ({}); the next boot retries", e.javaClass.simpleName)
            }
        }
    }

    suspend fun run(): Result {
        if (profiles.isCustomerClassBackfillDone()) return Result(alreadyDone = true)
        val keyed = HashMap<String, Boolean>()
        var scanned = 0
        var byok = 0
        var paygo = 0
        var skipped = 0
        var startKey: Map<String, AttributeValue>? = null
        do {
            val page = profiles.scanProfilesWithoutClass(startKey)
            for (row in page.rows) {
                scanned++
                val customerId = row.customerId
                if (customerId.isNullOrBlank()) {
                    skipped++
                    continue
                }
                val hasOwnKeys = keyed.getOrPut(customerId) { hasStoredKeys(customerId) }
                val accountClass = if (hasOwnKeys) AccountClass.BYOK else AccountClass.PAYGO
                val tier = when {
                    hasOwnKeys -> null
                    row.client == AppConfig.CLIENT_ADMIN_PANEL -> AccountTier.PAID
                    else -> AccountTier.FREE
                }
                val counted = mode == Mode.DRY_RUN || profiles.setInitialAccountClass(row.sub, row.client, accountClass, tier)
                when {
                    !counted -> skipped++
                    accountClass == AccountClass.BYOK -> byok++
                    else -> paygo++
                }
            }
            startKey = page.nextKey
        } while (startKey != null)
        if (mode == Mode.APPLY) profiles.markCustomerClassBackfillDone(byok, paygo)
        logger.warn(
            "Customer class migration {}: {} rows read, {} BYOK, {} PAYGO, {} skipped",
            if (mode == Mode.APPLY) "done" else "dry run, nothing written",
            scanned, byok, paygo, skipped
        )
        return Result(alreadyDone = false, scanned = scanned, byok = byok, paygo = paygo, skipped = skipped)
    }

    private suspend fun hasStoredKeys(customerId: String): Boolean =
        credentials.hasStoredVendorKey(customerId) ||
            credentials.hasVectorDBConfig(customerId) ||
            credentials.hasToolCredentials(customerId, WEB_SEARCH_TOOL_TYPE)

    private companion object {
        const val WEB_SEARCH_TOOL_TYPE = "WEB_SEARCH"
    }
}
