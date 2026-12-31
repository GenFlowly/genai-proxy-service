import { config } from './env'

const BASE = config.backend.baseUrl
const API_PREFIX = '/api/v1'

const usageQuery = (customerId: string, from: string, to: string) =>
    new URLSearchParams({ customerId, from, to }).toString()

/**
 * The proxy's URLs. Path segments and query values are encoded: a graph or customer id comes from
 * the page URL, so a crafted link must not steer a call, made with the admin's token, to another
 * path or add parameters to it.
 */
export const endpoints = {
    onboardCustomer: `${BASE}${API_PREFIX}/onboard`,
    createInstruction: `${BASE}${API_PREFIX}/instruction`,
    getCustomerInstructions: `${BASE}${API_PREFIX}/instructions`,
    shareInstruction: `${BASE}${API_PREFIX}/instruction/share`,
    /** An instruction's versions, newest first, and each version's content. */
    instructionVersioning: (instructionId: string) => `${BASE}${API_PREFIX}/versioning/instructions/${encodeURIComponent(instructionId)}`,
    systemApiKeys: `${BASE}${API_PREFIX}/admin/system-api-keys`,
    systemApiKeysOfKind: (kind: string) => `${BASE}${API_PREFIX}/admin/system-api-keys?kind=${encodeURIComponent(kind)}`,
    systemApiKey: (keyId: string) => `${BASE}${API_PREFIX}/admin/system-api-keys/${encodeURIComponent(keyId)}`,
    systemApiKeyAction: (keyId: string, action: 'validate' | 'rotate' | 'retire') =>
        `${BASE}${API_PREFIX}/admin/system-api-keys/${encodeURIComponent(keyId)}/${action}`,
    systemApiKeyUsage: (keyId: string, days: number) =>
        `${BASE}${API_PREFIX}/admin/system-api-keys/${encodeURIComponent(keyId)}/usage?days=${encodeURIComponent(String(days))}`,
    systemApiKeyModels: (aiVendor: string) => `${BASE}${API_PREFIX}/admin/system-api-keys/models?aiVendor=${encodeURIComponent(aiVendor)}`,
    providers: `${BASE}${API_PREFIX}/providers`,
    customersLookup: (query: string) => `${BASE}${API_PREFIX}/admin/customers/lookup?q=${encodeURIComponent(query)}`,
    customer: (customerId: string) => `${BASE}${API_PREFIX}/admin/customers?customerId=${encodeURIComponent(customerId)}`,
    customerUsage: (customerId: string, from: string, to: string) =>
        `${BASE}${API_PREFIX}/admin/customers/usage?${usageQuery(customerId, from, to)}`,
    customerUsageCsv: (customerId: string, from: string, to: string) =>
        `${BASE}${API_PREFIX}/admin/customers/usage.csv?${usageQuery(customerId, from, to)}`,
    customerIndex: (customerId: string) => `${BASE}${API_PREFIX}/admin/customers/${encodeURIComponent(customerId)}/index`,
    customerReindex: (customerId: string) => `${BASE}${API_PREFIX}/admin/customers/${encodeURIComponent(customerId)}/index/reindex`,
    paygoLimits: `${BASE}${API_PREFIX}/admin/paygo-limits`,
    agents: `${BASE}${API_PREFIX}/agents`,
    agentsGraph: `${BASE}${API_PREFIX}/agents/graph`,
    agentSpec: `${BASE}${API_PREFIX}/agents/spec`,
    agentSpecValidate: `${BASE}${API_PREFIX}/agents/validate`,
    agentSpecImport: `${BASE}${API_PREFIX}/agents/import`,
    agentSpecExport: (graphId: string, format: string) =>
        `${BASE}${API_PREFIX}/agents/${encodeURIComponent(graphId)}/export?format=${encodeURIComponent(format)}`,
    agent: (graphId: string) => `${BASE}${API_PREFIX}/agents/${encodeURIComponent(graphId)}`,
    agentValidation: (graphId: string) => `${BASE}${API_PREFIX}/agents/${encodeURIComponent(graphId)}/validation`,
    agentCheck: `${BASE}${API_PREFIX}/agents/check`,
    agentTestRuns: (graphId: string) => `${BASE}${API_PREFIX}/agents/${encodeURIComponent(graphId)}/test-runs`,
    agentTestRun: (graphId: string, runId: string) =>
        `${BASE}${API_PREFIX}/agents/${encodeURIComponent(graphId)}/test-runs/${encodeURIComponent(runId)}`,
    /**
     * An agent's versions and the admin's draft of it: through the admin API for a System agent,
     * the account's own versioning API for one of the admin account's agents. Both answer alike.
     */
    agentVersioning: (graphId: string, system: boolean) =>
        system
            ? `${BASE}${API_PREFIX}/admin/agents/${encodeURIComponent(graphId)}`
            : `${BASE}${API_PREFIX}/versioning/agents/${encodeURIComponent(graphId)}`,
    /** The helper library an agent's steps call: System's for a System agent, the admin account's for its own. */
    helpers: (system: boolean) => `${BASE}${API_PREFIX}${system ? '/admin' : ''}/helpers`,
    helper: (helperId: string, system: boolean) => `${BASE}${API_PREFIX}${system ? '/admin' : ''}/helpers/${encodeURIComponent(helperId)}`,
    customerTools: `${BASE}${API_PREFIX}/tools`,
    connectors: `${BASE}${API_PREFIX}/connectors`,
    generateTextStream: `${BASE}${API_PREFIX}/generate-text-stream`,
    cancelGeneration: (generationId: string) =>
        `${BASE}${API_PREFIX}/generations/cancel?responseMessageId=${encodeURIComponent(generationId)}`,
    resumeRun: (runId: string) => `${BASE}${API_PREFIX}/runs/${encodeURIComponent(runId)}/resume`,
    requestAgentMap: `${BASE}${API_PREFIX}/admin/request-agent-map`,
    vendorAllowlist: `${BASE}${API_PREFIX}/admin/vendor-allowlist`,
    vendorAllowlistModels: (vendor: string) => `${BASE}${API_PREFIX}/admin/vendor-allowlist/models?vendor=${encodeURIComponent(vendor)}`,
    adminReports: `${BASE}${API_PREFIX}/admin/reports`,
    adminReport: (entityId: string, reporterCustomerId: string) =>
        `${BASE}${API_PREFIX}/admin/reports/${encodeURIComponent(entityId)}/${encodeURIComponent(reporterCustomerId)}`,
    usageRateCard: `${BASE}${API_PREFIX}/admin/usage-rate-card`,
    modelCatalogRefresh: (vendor?: string) =>
        `${BASE}${API_PREFIX}/admin/model-catalog/refresh${vendor ? `?vendor=${encodeURIComponent(vendor)}` : ''}`,
    defaultGraph: `${BASE}${API_PREFIX}/admin/default-graph`,
    requestAgentMapEntry: (requestType: string) =>
        `${BASE}${API_PREFIX}/admin/request-agent-map/${encodeURIComponent(requestType)}`,
}
