import { endpoints } from '../config/endpoints'
import { apiDownload, apiFetch } from '../api/client'
import {
    AdminCustomer,
    AdminCustomerClassResponse,
    AdminCustomerIndexResponse,
    AdminCustomerLookupResponse,
    AdminCustomerUsageResponse,
    FreeCaps,
    PaygoLimitsResponse,
    PatchAdminCustomerRequest,
} from '../models/customers.models'

/** The customers [query] names exactly: an email, a username or a customer id; at most 25. */
export function lookupCustomers(query: string): Promise<AdminCustomerLookupResponse> {
    return apiFetch<AdminCustomerLookupResponse>(endpoints.customersLookup(query))
}

/** The customer with [customerId], through the lookup by id; null when there is none. */
export async function getCustomer(customerId: string): Promise<AdminCustomer | null> {
    const { customers } = await lookupCustomers(customerId)
    return customers.find((customer) => customer.customerId === customerId) ?? null
}

export function patchCustomer(customerId: string, change: PatchAdminCustomerRequest): Promise<AdminCustomerClassResponse> {
    return apiFetch<AdminCustomerClassResponse>(endpoints.customer(customerId), { method: 'PATCH', body: change })
}

export function getPaygoLimits(): Promise<PaygoLimitsResponse> {
    return apiFetch<PaygoLimitsResponse>(endpoints.paygoLimits)
}

export function putPaygoLimits(free: FreeCaps): Promise<PaygoLimitsResponse> {
    return apiFetch<PaygoLimitsResponse>(endpoints.paygoLimits, { method: 'PUT', body: { free } })
}

/** [customerId]'s usage between two UTC dates ("YYYY-MM-DD"), both included, at most 90 days. */
export function getCustomerUsage(customerId: string, from: string, to: string): Promise<AdminCustomerUsageResponse> {
    return apiFetch<AdminCustomerUsageResponse>(endpoints.customerUsage(customerId, from, to))
}

/** The same window as CSV, through the Bearer header (never a token in a link). */
export function downloadCustomerUsageCsv(customerId: string, from: string, to: string): Promise<Blob> {
    return apiDownload(endpoints.customerUsageCsv(customerId, from, to))
}

/** How [customerId]'s items stand in the search index; it can take half a minute. */
export function getCustomerIndex(customerId: string): Promise<AdminCustomerIndexResponse> {
    return apiFetch<AdminCustomerIndexResponse>(endpoints.customerIndex(customerId))
}

/** Has every item of [customerId] looked at again; it runs in the background. */
export async function reindexCustomer(customerId: string): Promise<void> {
    await apiFetch<unknown>(endpoints.customerReindex(customerId), { method: 'POST', body: {} })
}
