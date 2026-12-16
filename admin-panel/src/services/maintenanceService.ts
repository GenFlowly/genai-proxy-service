import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'

/** One vendor a catalog refresh stored models for. */
export interface VendorCatalogRefresh {
    /** Provider catalog id, e.g. "openai". */
    vendor: string
    modelsStored: number
    /** When its rows were stored (UTC ISO-8601). */
    refreshedAt: string
}

export interface ModelCatalogRefreshResponse {
    /** Models stored per vendor this round (stored vendor name → count, as text). */
    modelsStored: Record<string, string>
    vendors?: VendorCatalogRefresh[]
}

/**
 * Rebuilds the model catalog from every vendor with a system key and the providers' price map,
 * or, given a catalog id, that vendor's rows alone.
 */
export function refreshModelCatalog(vendor?: string): Promise<ModelCatalogRefreshResponse> {
    return apiFetch<ModelCatalogRefreshResponse>(endpoints.modelCatalogRefresh(vendor), { method: 'POST' })
}
