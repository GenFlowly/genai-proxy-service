package com.genflowly.models.api

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonTransformingSerializer
import kotlinx.serialization.json.buildJsonObject

/** One vendor row on the admin "Vendor allowlist" page. */
@Serializable
data class VendorAllowlistEntry(
    /** Provider catalog id (LiteLLM id, e.g. "openai", "xai") */
    val id: String,
    val displayName: String,
    /** First-party langchain integration vs LiteLLM path */
    val native: Boolean,
    val allowed: Boolean,
    /** The models customers may pick; empty means every model the catalog lists. */
    val models: List<String> = emptyList(),
    /** How many chat models the catalog lists for this vendor. */
    val modelCount: Int = 0,
    /** The vendor's public price page, for the rate card link; null when none is configured. */
    val pricingUrl: String? = null,
)

@Serializable
data class GetVendorAllowlistResponse(
    val vendors: List<VendorAllowlistEntry>,
    /** False until an admin has saved the list at least once (= all allowed) */
    val configured: Boolean,
    /** When the list was last saved (UTC ISO-8601), and by which admin's customer id. */
    val updatedAt: String? = null,
    val updatedBy: String? = null,
)

/** One allowed vendor in a save: its catalog id and the models customers may pick (empty = every model). */
@Serializable
data class AllowedVendor(
    val id: String,
    val models: List<String> = emptyList(),
)

/**
 * An [AllowedVendor] as the PUT body spells it: an object, or a bare catalog
 * id, which is what saves from before per-vendor model lists send.
 */
object AllowedVendorSerializer : JsonTransformingSerializer<AllowedVendor>(AllowedVendor.serializer()) {
    override fun transformDeserialize(element: JsonElement): JsonElement =
        if (element is JsonPrimitive && element.isString) buildJsonObject { put("id", element) } else element
}

@Serializable
data class PutVendorAllowlistRequest(
    /**
     * The vendors customers may see, each a catalog id or `{id, models}`;
     * empty means all vendors stay visible with all their models.
     */
    val allowedVendors: List<@Serializable(with = AllowedVendorSerializer::class) AllowedVendor>
)

/** One catalog model of a vendor on the allowlist page, with the rates the platform charges for it. */
@Serializable
data class VendorCatalogModel(
    val name: String,
    val supportsTools: Boolean,
    val supportsVision: Boolean,
    val supportsPdfInput: Boolean,
    val maxInputTokens: Int? = null,
    /** USD per million tokens: the model catalog's rate, else the provider catalog's. */
    val inputCostPerMTok: Double? = null,
    val outputCostPerMTok: Double? = null,
)

/** GET /admin/vendor-allowlist/models?vendor=: every chat model the catalog lists for one vendor. */
@Serializable
data class VendorCatalogModelsResponse(
    /** Provider catalog id */
    val vendor: String,
    val models: List<VendorCatalogModel>,
    /** When the model catalog last stored this vendor's rates (UTC ISO-8601); null when it holds none. */
    val ratesAsOf: String? = null,
)

/** One vendor of a model catalog refresh: how many models it stored, and when. */
@Serializable
data class VendorCatalogRefreshResult(
    /** Provider catalog id */
    val vendor: String,
    val modelsStored: Int,
    /** UTC ISO-8601; the stored rows carry the same time as their updatedAt. */
    val refreshedAt: String,
)

@Serializable
data class ModelCatalogRefreshResponse(
    /** Models stored per vendor (stored vendor name → count, as text), as the System keys page reads it. */
    val modelsStored: Map<String, String>,
    val vendors: List<VendorCatalogRefreshResult>,
)
