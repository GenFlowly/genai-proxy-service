import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'

/** The Cost and Usage category priced at READ time (vs. LLM/Embedding, priced
 * from AIModelCatalog at write time) — see UsageRollupRepository. Vector DB
 * has no rate card: Zilliz bills by data size/compute, not per operation. */
export type UsageRateCardCategory = 'web_search'

export interface UsageRateCardEntry {
    category: UsageRateCardCategory
    rateKey: string
    usdRate: number
}

export interface GetUsageRateCardResponse {
    rates: UsageRateCardEntry[]
}

export function getUsageRateCard(): Promise<GetUsageRateCardResponse> {
    return apiFetch<GetUsageRateCardResponse>(endpoints.usageRateCard)
}

export async function putUsageRateCardEntry(entry: UsageRateCardEntry): Promise<void> {
    await apiFetch(endpoints.usageRateCard, { method: 'PUT', body: entry })
}
