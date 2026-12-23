package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.models.VendorPricingUrls
import com.genflowly.models.api.AIVendorModelList
import com.genflowly.models.api.ProviderCatalogResponse
import com.genflowly.providers.RetrievalServerClient
import org.slf4j.LoggerFactory

/**
 * Model discovery and API-key validation. Listing is catalog-based on the
 * retrieval-server side (LiteLLM catalog), so vendors are only queried for
 * key validation.
 */
class AIModelsService(
    private val customerCredentialsService: CustomerCredentialsService,
    private val retrievalServerClient: RetrievalServerClient
) {
    private val logger = LoggerFactory.getLogger(AIModelsService::class.java)

    suspend fun getModelsForVendors(
        vendors: List<AIVendor>,
        customerId: String,
        capability: String = "all"
    ): List<AIVendorModelList> {
        val startTime = System.currentTimeMillis()

        // A vendor lists models once the customer stored a key for it; the key itself isn't needed (UA-508).
        val keyed = vendors.filter { vendor ->
            customerCredentialsService.hasCustomerApiKey(vendor, customerId).also { stored ->
                if (!stored) logger.info("Skipping vendor {} as no API key is set.", vendor)
            }
        }

        val fetchedModels = retrievalServerClient.listModels(keyed, capability)

        val aiVendorModelList = vendors.map { vendor ->
            AIVendorModelList(
                aiVendor = vendor,
                modelsList = fetchedModels[vendor].orEmpty()
            )
        }

        val durationMs = System.currentTimeMillis() - startTime
        logger.info(
            "Total AI models fetch completed: vendors={}, totalDurationMs={}",
            vendors, durationMs
        )

        return aiVendorModelList
    }

    /** [vendor]'s catalog models, for a vendor a platform key exists for. */
    suspend fun getModelsForVendor(vendor: AIVendor): AIVendorModelList {
        val fetchedModels = retrievalServerClient.listModels(listOf(vendor))
        return AIVendorModelList(
            aiVendor = vendor,
            modelsList = fetchedModels[vendor].orEmpty()
        )
    }

    @Volatile
    private var withPricingUrls: Pair<ProviderCatalogResponse, ProviderCatalogResponse>? = null

    /**
     * BYOK vendor catalog (see retrieval /providers), each vendor with its
     * [VendorPricingUrls] link. The client caches the catalog for the
     * process, so the links are added once per catalog it hands out.
     */
    suspend fun getProviderCatalog(): ProviderCatalogResponse {
        val raw = retrievalServerClient.getProviderCatalog()
        withPricingUrls?.let { (source, decorated) -> if (source === raw) return decorated }
        val decorated = raw.copy(
            providers = raw.providers.map { provider ->
                provider.copy(pricingUrl = provider.pricingUrl ?: VendorPricingUrls.of(provider.id))
            }
        )
        withPricingUrls = raw to decorated
        return decorated
    }
}
