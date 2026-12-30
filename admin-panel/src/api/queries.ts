import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import { getCustomerInstructions, getInstructionHistory, getInstructionVersion } from '../services/instructionsService'
import { getAgents, getRequestAgentMap } from '../services/requestAgentsService'
import { getAgentGraph, getDefaultGraph } from '../services/defaultGraphService'
import { getVendorAllowlist, getVendorModels } from '../services/vendorAllowlistService'
import { getProviderCatalog, getSystemApiKeyUsage, getSystemVendorModels, listSystemApiKeys } from '../services/systemApiKeysService'
import { SystemKeyKind } from '../models/systemApiKeys.models'
import { getUsageRateCard } from '../services/usageRateCardService'
import { listContentReports, ReportStatus } from '../services/reportsService'
import { getCustomer, getCustomerIndex, getCustomerUsage, getPaygoLimits, lookupCustomers } from '../services/customersService'
import { AgentRef, getDraft, getVersion, getVersionHistory } from '../services/agentVersionsService'
import { listHelpers } from '../services/helpersService'
import { listConnectors, listCustomerTools } from '../services/ownToolsService'
import { toOwnToolOptions } from '../lib/ownTools'
import { AgentSnapshot } from '../models/agentEditor.models'

/** The model catalog refresh this session ran last: what it stored per vendor, or why it failed. */
export interface CatalogRefreshResult {
    /** When it finished (UTC ISO-8601). */
    at: string
    counts?: Record<string, number>
    error?: string
}

/**
 * Every read the panel makes, as react-query options: one cache entry per resource, shared by
 * every page and the sidebar counts, so a resource two screens need is fetched once.
 */
export const queries = {
    instructions: () => queryOptions({ queryKey: ['instructions'], queryFn: getCustomerInstructions }),
    /** An instruction's versions, newest first. */
    instructionHistory: (instructionId: string) =>
        queryOptions({ queryKey: ['instruction-history', instructionId], queryFn: () => getInstructionHistory(instructionId) }),
    /** One version of an instruction; a version never changes. */
    instructionVersion: (instructionId: string, version: number) =>
        queryOptions({
            queryKey: ['instruction-version', instructionId, version],
            queryFn: () => getInstructionVersion(instructionId, version),
            staleTime: Infinity,
        }),
    agents: () => queryOptions({ queryKey: ['agents'], queryFn: getAgents }),
    requestAgentMap: () => queryOptions({ queryKey: ['request-agent-map'], queryFn: getRequestAgentMap }),
    defaultGraph: () => queryOptions({ queryKey: ['default-graph'], queryFn: getDefaultGraph }),
    agentGraph: (graphId: string) =>
        queryOptions({ queryKey: ['agent-graph', graphId], queryFn: () => getAgentGraph(graphId) }),
    /**
     * The admin's draft of an agent, read once each time its editor opens: the editor starts on
     * it, and its autosave owns it from then on, so it is never refetched while open.
     */
    agentDraft: (agent: AgentRef) =>
        queryOptions({
            queryKey: ['agent-draft', agent.graphId, agent.system],
            queryFn: () => getDraft<AgentSnapshot>(agent),
            staleTime: Infinity,
            gcTime: 0,
        }),
    /** An agent's versions, newest first, a page at a time, with the admin's draft. */
    agentVersions: (agent: AgentRef) =>
        infiniteQueryOptions({
            queryKey: ['agent-versions', agent.graphId, agent.system],
            queryFn: ({ pageParam }) => getVersionHistory(agent, pageParam),
            initialPageParam: null as number | null,
            getNextPageParam: (last) => last.nextBefore ?? undefined,
        }),
    /** One version as spec text; a version never changes. */
    agentVersion: (agent: AgentRef, version: number) =>
        queryOptions({
            queryKey: ['agent-version', agent.graphId, agent.system, version],
            queryFn: () => getVersion(agent, version),
            staleTime: Infinity,
        }),
    /**
     * The admin account's own tools for its agents' Tools tab: the names from GET /tools, the MCP
     * connectors' labels from GET /connectors (a failed list only costs the labels).
     */
    ownTools: () =>
        queryOptions({
            queryKey: ['own-tools'],
            queryFn: async () => {
                const [tools, connectors] = await Promise.all([listCustomerTools(), listConnectors().catch(() => [])])
                return toOwnToolOptions(tools, connectors)
            },
        }),
    /** The helper library System agents call, or the admin account's; a save or delete invalidates 'helpers'. */
    helpers: (system: boolean) => queryOptions({ queryKey: ['helpers', system], queryFn: () => listHelpers(system) }),
    /** Also the provider catalog's display names, which change rarely. */
    vendorAllowlist: () =>
        queryOptions({ queryKey: ['vendor-allowlist'], queryFn: getVendorAllowlist, staleTime: 5 * 60_000 }),
    /** One vendor's catalog models with the model catalog's rates; a rates refresh invalidates it. */
    vendorModels: (vendor: string) =>
        queryOptions({ queryKey: ['vendor-models', vendor], queryFn: () => getVendorModels(vendor), staleTime: 5 * 60_000 }),
    /** The platform keys of one kind; every key change invalidates the 'system-api-keys' prefix. */
    systemApiKeys: (kind: SystemKeyKind) =>
        queryOptions({ queryKey: ['system-api-keys', kind], queryFn: () => listSystemApiKeys(kind) }),
    /** One key's daily usage; the proxy recomputes it once a minute. */
    systemApiKeyUsage: (keyId: string, days: number) =>
        queryOptions({ queryKey: ['system-api-key-usage', keyId, days], queryFn: () => getSystemApiKeyUsage(keyId, days), staleTime: 60_000 }),
    /** The chat provider catalog with its models, which changes rarely; read only where a lock is picked. */
    providerCatalog: () =>
        queryOptions({ queryKey: ['provider-catalog'], queryFn: getProviderCatalog, staleTime: 5 * 60_000 }),
    /** A vendor's models under the system key; a vendor without one answers an error, read as no models. */
    systemVendorModels: (vendor: string) =>
        queryOptions({
            queryKey: ['system-vendor-models', vendor],
            queryFn: async () => {
                try {
                    return (await getSystemVendorModels(vendor)).models
                } catch {
                    return [] as string[]
                }
            },
            staleTime: 5 * 60_000,
        }),
    usageRateCard: () => queryOptions({ queryKey: ['usage-rate-card'], queryFn: getUsageRateCard }),
    reports: (status: ReportStatus) =>
        infiniteQueryOptions({
            queryKey: ['reports', status],
            queryFn: ({ pageParam }) => listContentReports(status, pageParam),
            initialPageParam: null as string | null,
            getNextPageParam: (last) => last.nextCursor ?? undefined,
        }),
    /**
     * The last catalog refresh of this session; the proxy keeps no history, so it lives only in
     * this cache (null until the first refresh) and survives moving between pages.
     */
    modelCatalogRefresh: () =>
        queryOptions({
            queryKey: ['model-catalog-refresh'],
            queryFn: async (): Promise<CatalogRefreshResult | null> => null,
            staleTime: Infinity,
            gcTime: Infinity,
        }),
    /** The FREE caps in force; every customer page reads them. */
    paygoLimits: () => queryOptions({ queryKey: ['paygo-limits'], queryFn: getPaygoLimits }),
    /** The customers a search names; a class change invalidates the 'customers' prefix. */
    customerLookup: (query: string) =>
        queryOptions({ queryKey: ['customers', 'lookup', query], queryFn: () => lookupCustomers(query) }),
    customer: (customerId: string) =>
        queryOptions({ queryKey: ['customers', 'one', customerId], queryFn: () => getCustomer(customerId) }),
    /**
     * The Customers page's last search, kept in this cache only (never in the URL, which would put
     * an email in the browser history) so coming back to the page shows it again.
     */
    lastCustomerSearch: () =>
        queryOptions({
            queryKey: ['customer-last-search'],
            queryFn: async (): Promise<string> => '',
            initialData: '',
            staleTime: Infinity,
            gcTime: Infinity,
        }),
    /** One customer's usage between two UTC dates; the proxy answers 304 while nothing changed. */
    customerUsage: (customerId: string, from: string, to: string) =>
        queryOptions({ queryKey: ['customer-usage', customerId, from, to], queryFn: () => getCustomerUsage(customerId, from, to) }),
    /** How a customer's items stand in the search index: slow, and only two may ask at once, so nothing repeats it by itself. */
    customerIndex: (customerId: string) =>
        queryOptions({ queryKey: ['customer-index', customerId], queryFn: () => getCustomerIndex(customerId) }),
    /** The sidebar's open-report count: one report's worth of the list, for its openCount. */
    openReportsCount: () =>
        queryOptions({
            queryKey: ['reports', 'open-count'],
            queryFn: async () => (await listContentReports('OPEN', null, 1)).openCount,
        }),
}
