import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'

export interface VendorAllowlistEntry {
    /** Provider catalog id (LiteLLM id, e.g. "openai", "xai") */
    id: string
    displayName: string
    /** First-party langchain integration vs LiteLLM path */
    native: boolean
    allowed: boolean
}

export interface GetVendorAllowlistResponse {
    vendors: VendorAllowlistEntry[]
    /** False until an admin has saved the list at least once (= all allowed) */
    configured: boolean
}

export function getVendorAllowlist(): Promise<GetVendorAllowlistResponse> {
    return apiFetch<GetVendorAllowlistResponse>(endpoints.vendorAllowlist)
}

export async function putVendorAllowlist(allowedVendors: string[]): Promise<void> {
    await apiFetch(endpoints.vendorAllowlist, { method: 'PUT', body: { allowedVendors } })
}
