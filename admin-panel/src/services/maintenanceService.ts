import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'

export interface ModelCatalogRefreshResponse {
    /** Models stored per vendor this round (vendor name → count, as text). */
    modelsStored: Record<string, string>
}

/** Rebuilds the model catalog from every vendor with a system key and the providers' price map. */
export function refreshModelCatalog(): Promise<ModelCatalogRefreshResponse> {
    return apiFetch<ModelCatalogRefreshResponse>(endpoints.modelCatalogRefresh, { method: 'POST' })
}
