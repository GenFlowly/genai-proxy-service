import { config } from './env'

const BASE = config.backend.baseUrl
const API_PREFIX = '/api/v1'

/**
 * The proxy's URLs. Path segments are encoded: a graph id comes from the page URL, so a crafted
 * link must not steer a call, made with the admin's token, to another path.
 */
export const endpoints = {
    onboardCustomer: `${BASE}${API_PREFIX}/onboard`,
    createInstruction: `${BASE}${API_PREFIX}/instruction`,
    getCustomerInstructions: `${BASE}${API_PREFIX}/instructions`,
    shareInstruction: `${BASE}${API_PREFIX}/instruction/share`,
    systemApiKeys: `${BASE}${API_PREFIX}/admin/system-api-keys`,
    systemApiKeysOfKind: (kind: string) => `${BASE}${API_PREFIX}/admin/system-api-keys?kind=${encodeURIComponent(kind)}`,
    systemApiKey: (keyId: string) => `${BASE}${API_PREFIX}/admin/system-api-keys/${encodeURIComponent(keyId)}`,
    systemApiKeyAction: (keyId: string, action: 'validate' | 'rotate' | 'retire') =>
        `${BASE}${API_PREFIX}/admin/system-api-keys/${encodeURIComponent(keyId)}/${action}`,
    systemApiKeyUsage: (keyId: string, days: number) =>
        `${BASE}${API_PREFIX}/admin/system-api-keys/${encodeURIComponent(keyId)}/usage?days=${encodeURIComponent(String(days))}`,
    systemApiKeyModels: (aiVendor: string) => `${BASE}${API_PREFIX}/admin/system-api-keys/models?aiVendor=${encodeURIComponent(aiVendor)}`,
    providers: `${BASE}${API_PREFIX}/providers`,
    agents: `${BASE}${API_PREFIX}/agents`,
    agentsGraph: `${BASE}${API_PREFIX}/agents/graph`,
    agentSpec: `${BASE}${API_PREFIX}/agents/spec`,
    agentSpecValidate: `${BASE}${API_PREFIX}/agents/validate`,
    agentSpecImport: `${BASE}${API_PREFIX}/agents/import`,
    agentSpecExport: (graphId: string, format: string) =>
        `${BASE}${API_PREFIX}/agents/${encodeURIComponent(graphId)}/export?format=${encodeURIComponent(format)}`,
    agent: (graphId: string) => `${BASE}${API_PREFIX}/agents/${encodeURIComponent(graphId)}`,
    requestAgentMap: `${BASE}${API_PREFIX}/admin/request-agent-map`,
    vendorAllowlist: `${BASE}${API_PREFIX}/admin/vendor-allowlist`,
    adminReports: `${BASE}${API_PREFIX}/admin/reports`,
    adminReport: (entityId: string, reporterCustomerId: string) =>
        `${BASE}${API_PREFIX}/admin/reports/${encodeURIComponent(entityId)}/${encodeURIComponent(reporterCustomerId)}`,
    usageRateCard: `${BASE}${API_PREFIX}/admin/usage-rate-card`,
    modelCatalogRefresh: `${BASE}${API_PREFIX}/admin/model-catalog/refresh`,
    defaultGraph: `${BASE}${API_PREFIX}/admin/default-graph`,
    requestAgentMapEntry: (requestType: string) =>
        `${BASE}${API_PREFIX}/admin/request-agent-map/${encodeURIComponent(requestType)}`,
}
