package com.genflowly.service

import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import com.genflowly.DynamoDBConstants.WEB_SEARCH_TOOL_TYPE
import com.genflowly.messages.SearchMessage
import com.genflowly.models.AccountClass
import com.genflowly.models.CustomerEntitlements
import com.genflowly.models.EmbeddingVendor
import com.genflowly.providers.SearchAnswer
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.EmbeddingModelCatalogRepository
import kotlinx.coroutines.CancellationException
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * Keeps each customer's entitlement flags in step with their stored
 * credentials and answers what the flags allow. [refresh] runs after every
 * credential change. Features read [get] and fail fast when a flag is off, so
 * no text is sent to be embedded or stored when it has nowhere to go.
 */
class CustomerEntitlementService(
    private val customerProfileRepository: CustomerProfileRepository,
    private val customerCredentialsRepository: CustomerCredentialsRepository,
    private val embeddingModelCatalogRepository: EmbeddingModelCatalogRepository,
    /** Class and tier; without it every customer's flags come from their own credentials only. */
    private val accounts: CustomerAccountCache? = null,
    private val path: EmbeddingPath,
) {

    /**
     * The customer's entitlements. A profile saved before the flags existed
     * gets them derived from its credentials and stored on first read. A
     * PAYGO customer indexes and searches on the platform's embedding keys
     * and vector DB clusters, so those two flags are on for them whatever
     * they stored (the stored flags stay what their own credentials allow).
     * While PAYGO is off everyone gets the stored flags, with no class lookup.
     */
    suspend fun get(customerId: String): CustomerEntitlements =
        withPlatform(customerId, customerProfileRepository.getEntitlements(customerId) ?: refresh(customerId))

    private suspend fun withPlatform(customerId: String, stored: CustomerEntitlements): CustomerEntitlements {
        val account = accounts?.takeIf { it.paygoEnabled }?.accountOf(customerId) ?: return stored
        if (account.accountClass != AccountClass.PAYGO) return stored
        return stored.copy(isVectorDbStoringEnabled = true, isEmbeddingCreationEnabled = true)
    }

    /**
     * [get], or null when the flags can't be read. Callers then behave as if
     * the flags didn't exist: a failed read must not switch a feature off.
     */
    suspend fun getOrNull(customerId: String): CustomerEntitlements? = try {
        get(customerId)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        logger.warn { "Could not read entitlements for $customerId: ${e.message}" }
        null
    }

    /** The stage's index embeds what is saved ([EmbeddingPath]). */
    val indexEmbeds: Boolean get() = path.byTheIndex

    /**
     * Whether a text the customer saves goes to the encoding server or the engine to be embedded into their collections:
     * never where the index embeds it. Flags that can't be read count as entitled: a failed read drops no text.
     */
    suspend fun embedsIntoCollections(customerId: String): Boolean = !indexEmbeds && getOrNull(customerId)?.canIndex != false

    /** Re-derives the customer's flags from their stored credentials and saves them. */
    suspend fun refresh(customerId: String): CustomerEntitlements {
        val entitlements = CustomerEntitlements(
            isVectorDbStoringEnabled = customerCredentialsRepository.hasVectorDBConfig(customerId),
            isEmbeddingCreationEnabled = hasEmbeddingKey(customerId),
            isWebSearchEnabled = hasWebSearchKey(customerId),
        )
        customerProfileRepository.saveEntitlements(customerId, entitlements)
        return entitlements
    }

    /**
     * What to tell a customer about how their search ran: [SearchMessage.SEARCH_KEYWORD_ONLY] when it was by words
     * alone and an embedding key is all they lack. Null otherwise: a key adds nothing to an account without a vector
     * DB, and flags that can't be read say nothing of what is missing.
     */
    suspend fun searchNotice(customerId: String, mode: String?): SearchMessage? {
        if (mode != SearchAnswer.KEYWORD_ONLY) return null
        val entitlements = getOrNull(customerId) ?: return null
        return SearchMessage.SEARCH_KEYWORD_ONLY
            .takeIf { entitlements.isVectorDbStoringEnabled && !entitlements.isEmbeddingCreationEnabled }
    }

    /**
     * A stored key for a vendor that embeds (the OPENAI row doubles as the
     * chat key), valid, and not rejected by the embedding probe. The
     * HUGGINGFACE token only downloads tokenizers, so it never counts.
     */
    private suspend fun hasEmbeddingKey(customerId: String): Boolean {
        val itemsByVendor = customerCredentialsRepository.getCustomerVendorItems(customerId)
            .associateBy { it[AI_VENDOR_KEY]?.s() }
        return EmbeddingVendor.entries.filter { it.embeds }.any { vendor ->
            val item = itemsByVendor[vendor.name] ?: return@any false
            // Legacy items may lack the validity flag: a stored key counts as valid.
            !item["apiKey"]?.s().isNullOrBlank() && item["isAPIKeyValid"]?.bool() != false &&
                !probeRejected(customerId, vendor)
        }
    }

    private suspend fun probeRejected(customerId: String, vendor: EmbeddingVendor): Boolean =
        runCatching { embeddingModelCatalogRepository.getProbed(customerId, vendor.name) }
            .getOrNull()?.authFailed == true

    private suspend fun hasWebSearchKey(customerId: String): Boolean =
        !customerCredentialsRepository.getCustomerToolCredentials(customerId, WEB_SEARCH_TOOL_TYPE)
            ?.get("credentials")?.s().isNullOrBlank()
}
