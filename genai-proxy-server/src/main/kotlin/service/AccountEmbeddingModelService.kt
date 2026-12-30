package com.genflowly.service

import com.genflowly.EmbeddingConstants
import com.genflowly.models.EmbeddingVendor
import com.genflowly.models.toProviderString
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository

/** The one model an account embeds with; [id] is the engine's name for it (`<provider>/<model>`, graph.embedder). */
data class AccountEmbeddingModel(val vendor: EmbeddingVendor, val modelName: String) {
    val modelType: String get() = vendor.toProviderString()
    val id: String get() = "$modelType/$modelName"
}

/**
 * The account's embedding model (UA-637, I-9 rule 30): the vendor of its embedding key, and the model it
 * chose (AIConfigPreferences.embeddingModel) when that model is the key's vendor's, else the vendor's default
 * ([defaults], AppConfig.embeddingDefaultModels). Null without an embedding key: a web-only account without
 * one has no vectors, and a Mac embeds on its own granite model. With keys for both vendors the chosen model's
 * vendor wins, else Voyage (a key kept for embeddings alone) over OpenAI (a chat key that doubles as one).
 */
class AccountEmbeddingModelService(
    private val credentials: CustomerCredentialsRepository,
    private val profiles: CustomerProfileRepository,
    private val defaults: Map<String, String> = emptyMap(),
) {
    /** [asOfNow]: what is stored at this moment, and an error when it can't be read rather than the vendor's default. */
    suspend fun resolve(customerId: String, asOfNow: Boolean = false): AccountEmbeddingModel? {
        val keyed = PREFERENCE.filter { vendor -> !credentials.getCustomerApiKey(vendor.name, customerId).isNullOrBlank() }
        if (keyed.isEmpty()) return null
        val chosen = runCatching { profiles.getAIConfigPreferences(customerId, consistent = asOfNow)?.embeddingModel }
            .getOrElse { if (asOfNow) throw it else null }
            ?.trim()?.takeIf { it.isNotEmpty() }
        val chosenVendor = chosen?.let { EmbeddingConstants.vendorFor(it) }
        if (chosen != null && chosenVendor != null && chosenVendor in keyed) return AccountEmbeddingModel(chosenVendor, chosen)
        val vendor = keyed.first()
        return AccountEmbeddingModel(vendor, defaults[vendor.toProviderString()] ?: EmbeddingConstants.defaultModelFor(vendor))
    }

    companion object {
        private val PREFERENCE = listOf(EmbeddingVendor.VOYAGE, EmbeddingVendor.OPENAI)
    }
}
