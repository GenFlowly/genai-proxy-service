package com.genflowly.service

import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.PaygoMessage
import com.genflowly.messages.invalidInput
import com.genflowly.models.AIVendor
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyTier
import com.genflowly.models.retrieval.RetrievalResult
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.models.toProviderString
import com.genflowly.observability.Metrics
import com.genflowly.observability.metricVendor
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * A PAYGO customer's chat turn found no platform key for its vendor and tier.
 * The chat routes answer it with 503 and NO_PLATFORM_KEY, before anything of
 * the turn is saved.
 */
class NoPlatformKeyException(val vendor: AIVendor) :
    RuntimeException("No platform key for ${vendor.toProviderString()}"), HasServerMessage {
    override val serverMessage = PaygoMessage.NO_PLATFORM_KEY
    override val params = emptyMap<String, String>()
}

/**
 * The key one chat turn runs on: the customer's own key for the vendor, or a
 * platform key. Names the key, never holds it: the retrieval server reads the
 * customer's key by customer id, a platform key by [platformKeyId] (UA-508).
 */
class ChatKey internal constructor(
    val aiVendor: AIVendor,
    /** The model the turn runs: the requested one, or the platform key's locked model. */
    val model: String,
    /** The SystemApiKeys row of a platform key; null for the customer's own key. */
    val platformKeyId: String? = null,
    internal val requestedModel: String = model,
    internal val tier: SystemKeyTier? = null,
    /** Platform keys this turn already ran on, [platformKeyId] included. */
    internal val tried: Set<String> = emptySet(),
) {
    override fun toString(): String =
        "ChatKey(aiVendor=$aiVendor, model=$model, platformKeyId=$platformKeyId, tier=$tier)"
}

/**
 * Picks the key a chat turn runs on. The customer's own key for the vendor
 * always wins. Without one, a PAYGO customer runs on a platform key of the
 * [platformKeys] pool for their tier (FREE uses FREE and ANY keys, PAID uses
 * PAID and ANY), and the admin panel's own account on any key (ANY); a key
 * locked to a model runs that model. BYOK and unclassified customers never
 * touch the pool and get GENERATION_API_KEY_NOT_FOUND, as before.
 *
 * Costs one DynamoDB read (whether the customer stored a key for the vendor)
 * and no KMS call: the class and tier come from [accounts], which the auth
 * path fills, and the pool is in memory.
 *
 * After a vendor failure on a platform key, [next] reacts like the internal
 * generations do (401: the key is marked INVALID; 429: it sits out a
 * cool-down) and hands out the vendor's next key, at most [MAX_KEYS_PER_TURN]
 * keys per turn.
 */
class ChatKeyResolver(
    private val credentials: CustomerCredentialsService,
    private val accounts: CustomerAccountCache? = null,
    private val platformKeys: PlatformKeyPool? = null,
) {
    /**
     * The key [customerId]'s turn on [vendor] and [model] runs on. Throws
     * GENERATION_API_KEY_NOT_FOUND for a customer outside the pool with no
     * key of their own, and [NoPlatformKeyException] for one in the pool
     * when no key fits. [adminPanel]: the request came on the admin panel's
     * token, so the account is the admin panel's own.
     */
    suspend fun resolve(customerId: String, vendor: AIVendor, model: String, adminPanel: Boolean = false): ChatKey {
        if (credentials.hasCustomerApiKey(vendor, customerId)) return ChatKey(vendor, model)
        val tier = platformTier(customerId, adminPanel)
            ?: invalidInput(GenerationMessage.GENERATION_API_KEY_NOT_FOUND, "vendor" to vendor)
        val key = pick(vendor, tier, model, emptySet())
        if (key == null) {
            Metrics.count("chat_platform_key_total", 1.0, "result" to "none", "vendor" to vendor.metricVendor())
            logger.warn { "No ${tier.name} platform key for ${vendor.toProviderString()}; chat turn of $customerId refused" }
            throw NoPlatformKeyException(vendor)
        }
        Metrics.count("chat_platform_key_total", 1.0, "result" to "selected", "vendor" to vendor.metricVendor())
        logger.info { "Chat turn of $customerId runs on platform key ${key.platformKeyId} (${tier.name}, model ${key.model})" }
        return key
    }

    /**
     * After [failure] on [key]: a rejected platform key is marked INVALID
     * and a rate-limited one cools down, and the vendor's next key comes
     * back; null when [key] is the customer's own, the failure says nothing
     * about the key, or no other key fits.
     */
    fun next(key: ChatKey, failure: KeyFailure): ChatKey? {
        val keyId = key.platformKeyId ?: return null
        val pool = platformKeys ?: return null
        when (failure) {
            KeyFailure.REJECTED -> pool.reportRejected(keyId, "Rejected by the vendor during a chat turn")
            KeyFailure.RATE_LIMITED -> pool.coolDown(keyId)
            KeyFailure.OTHER -> return null
        }
        val next = key.tier?.takeIf { key.tried.size < MAX_KEYS_PER_TURN }
            ?.let { pick(key.aiVendor, it, key.requestedModel, key.tried) }
        Metrics.count(
            "chat_platform_key_total", 1.0,
            "result" to if (next == null) "exhausted" else "next",
            "vendor" to key.aiVendor.metricVendor(),
        )
        logger.warn { "Platform key $keyId failed a chat turn ($failure); ${next?.platformKeyId?.let { "next key $it" } ?: "no next key"}" }
        return next
    }

    /**
     * What a stream error says about the key the turn ran on: only a
     * platform key's errors are read, so a customer's own key is never
     * retried or marked. A 403 (permission denied) leaves the key alone.
     */
    fun failureOf(key: ChatKey, error: StreamChunk.Error): KeyFailure {
        if (key.platformKeyId == null) return KeyFailure.OTHER
        val text = listOfNotNull(error.message, error.detail).joinToString(" ")
        return when (error.errorType) {
            ERROR_TYPE_RATE_LIMIT -> KeyFailure.RATE_LIMITED
            ERROR_TYPE_AUTH -> KeyFailure.classify(text).takeIf { it != KeyFailure.OTHER }
                ?: if (FORBIDDEN.containsMatchIn(text.lowercase())) KeyFailure.OTHER else KeyFailure.REJECTED
            null, ERROR_TYPE_PROVIDER -> KeyFailure.classify(text)
            else -> KeyFailure.OTHER
        }
    }

    /**
     * What the failed non-streamed turn [result] says about [key]; see [failureOf]. Never that it is rejected: a step of
     * the turn may have run on another key, so this one only sits out a cool-down.
     */
    fun failureOf(key: ChatKey, result: RetrievalResult): KeyFailure = when {
        key.platformKeyId == null -> KeyFailure.OTHER
        result.keyFailure == KeyFailure.REJECTED -> KeyFailure.RATE_LIMITED
        else -> result.keyFailure
    }

    private fun pick(vendor: AIVendor, tier: SystemKeyTier, model: String, tried: Set<String>): ChatKey? {
        val selection = platformKeys?.select(SystemKeyKind.LLM, vendor.toProviderString(), tier, model, exclude = tried)
            ?: return null
        return ChatKey(
            aiVendor = vendor,
            model = selection.model ?: model,
            platformKeyId = selection.keyId,
            requestedModel = model,
            tier = tier,
            tried = tried + selection.keyId,
        )
    }

    /**
     * The tier a customer without their own key runs on: ANY for the admin
     * panel's own account, PAID or FREE for PAYGO, null (never the pool) for
     * BYOK and unclassified customers, and for everyone but the admin panel
     * while PAYGO is off, with no lookup.
     */
    private suspend fun platformTier(customerId: String, adminPanel: Boolean): SystemKeyTier? {
        if (platformKeys == null) return null
        if (adminPanel) return SystemKeyTier.ANY
        val account = accounts?.takeIf { it.paygoEnabled }?.accountOf(customerId) ?: return null
        if (account.accountClass != AccountClass.PAYGO) return null
        return if (account.tier == AccountTier.PAID) SystemKeyTier.PAID else SystemKeyTier.FREE
    }

    companion object {
        /** Platform keys one chat turn may run on before it gives up. */
        const val MAX_KEYS_PER_TURN = 3

        private const val ERROR_TYPE_AUTH = "auth"
        private const val ERROR_TYPE_RATE_LIMIT = "rate_limit"
        private const val ERROR_TYPE_PROVIDER = "provider_error"
        private val FORBIDDEN = Regex("\\b403\\b|permission denied|permission_denied|forbidden")

        /** The retrieval server's codes for a turn the vendor failed, whose detail is the vendor's own words. */
        private const val VENDOR_ERROR_CODE_PREFIX = "TURN_"
        private const val ERROR_DETAIL = "error_detail"

        /** The error a turn ends on when every platform key it tried failed. */
        fun noPlatformKeyError(): StreamChunk.Error = StreamChunk.Error.of(PaygoMessage.NO_PLATFORM_KEY, "no_platform_key")

        /**
         * [chunk] as a customer may see it: an error the vendor caused loses
         * the vendor's own words, which can quote the key's last characters
         * or an account's limits. The apps show the code's text instead.
         */
        fun scrub(chunk: StreamChunk): StreamChunk = when (chunk) {
            is StreamChunk.Error ->
                if (chunk.errorType == ERROR_TYPE_AUTH || chunk.errorType == ERROR_TYPE_RATE_LIMIT || isVendorError(chunk.code)) {
                    chunk.copy(detail = null)
                } else chunk
            is StreamChunk.Activity ->
                if (ERROR_DETAIL in chunk.json) chunk.copy(json = scrubActivity(chunk.json)) else chunk
            else -> chunk
        }

        private fun isVendorError(code: String?): Boolean = code?.startsWith(VENDOR_ERROR_CODE_PREFIX) == true

        private fun scrubActivity(json: String): String {
            val event = runCatching { Json.parseToJsonElement(json) as? JsonObject }.getOrNull() ?: return json
            val code = (event["error_code"] as? JsonPrimitive)?.contentOrNull
            if (!isVendorError(code) || ERROR_DETAIL !in event) return json
            return JsonObject(event - ERROR_DETAIL).toString()
        }
    }
}
