import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'

export interface VendorAllowlistEntry {
    /** Provider catalog id (LiteLLM id, e.g. "openai", "xai") */
    id: string
    displayName: string
    /** First-party langchain integration vs LiteLLM path */
    native: boolean
    allowed: boolean
    /** The models customers may pick; empty means every model the catalog lists. */
    models?: string[]
    /** How many chat models the catalog lists for this vendor. */
    modelCount?: number
    /** The vendor's public price page (https), for the rate card link. */
    pricingUrl?: string | null
}

export interface GetVendorAllowlistResponse {
    vendors: VendorAllowlistEntry[]
    /** False until an admin has saved the list at least once (= all allowed) */
    configured: boolean
    /** When the list was last saved (UTC ISO-8601), and by which admin's customer id. */
    updatedAt?: string | null
    updatedBy?: string | null
}

/** One allowed vendor in a save: its id and the models customers may pick (empty = every model). */
export interface AllowedVendor {
    id: string
    models: string[]
}

/** One catalog model of a vendor, with the rates the platform charges for it. */
export interface VendorCatalogModel {
    name: string
    supportsTools: boolean
    supportsVision: boolean
    supportsPdfInput: boolean
    maxInputTokens?: number | null
    /** USD per million tokens */
    inputCostPerMTok?: number | null
    outputCostPerMTok?: number | null
}

export interface VendorCatalogModelsResponse {
    vendor: string
    models: VendorCatalogModel[]
    /** When the model catalog last stored this vendor's rates (UTC ISO-8601); null when it holds none. */
    ratesAsOf?: string | null
}

export function getVendorAllowlist(): Promise<GetVendorAllowlistResponse> {
    return apiFetch<GetVendorAllowlistResponse>(endpoints.vendorAllowlist)
}

/** Replaces the allowlist and answers the saved list. */
export function putVendorAllowlist(allowedVendors: AllowedVendor[]): Promise<GetVendorAllowlistResponse> {
    return apiFetch<GetVendorAllowlistResponse>(endpoints.vendorAllowlist, { method: 'PUT', body: { allowedVendors } })
}

export function getVendorModels(vendor: string): Promise<VendorCatalogModelsResponse> {
    return apiFetch<VendorCatalogModelsResponse>(endpoints.vendorAllowlistModels(vendor))
}
