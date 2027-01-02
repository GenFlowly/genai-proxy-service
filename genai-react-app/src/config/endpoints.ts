import { config } from './env';

const BASE = config.backend.baseUrl;
const API_PREFIX = '/api/v1';

/** The version of the key that a removal takes away; without one, whichever key is stored. */
type KnownKey = { knownSavedAt?: string };

const queryOf = ({ knownSavedAt }: KnownKey) => knownSavedAt === undefined ? '' : `?knownSavedAt=${encodeURIComponent(knownSavedAt)}`;

export const endpoints = {
    onboardCustomer: `${BASE}${API_PREFIX}/onboard`,
    // 302 to the latest Mac app DMG; answers 404 until a release has been published.
    desktopDownload: `${BASE}${API_PREFIX}/desktop/releases/download`,
    storeCustomerVendorApiKey: `${BASE}${API_PREFIX}/store-api-key`,
    storeCustomerVendorConfig: `${BASE}${API_PREFIX}/store-vendor-config`,
    getEmbeddingKeys: `${BASE}${API_PREFIX}/embedding-keys`,
    deleteEmbeddingKey: (vendor: string, known: KnownKey = {}) => `${BASE}${API_PREFIX}/embedding-keys/${encodeURIComponent(vendor)}${queryOf(known)}`,
    storeEmbeddingKey: `${BASE}${API_PREFIX}/store-embedding-key`,
    getEmbeddingModels: `${BASE}${API_PREFIX}/embedding-models`,
    olderItems: `${BASE}${API_PREFIX}/embedding-models/older-items`,
    embedOlderItemsAgain: `${BASE}${API_PREFIX}/embedding-models/older-items/embed-again`,
    storeCustomerVectorDBConfig: `${BASE}${API_PREFIX}/store-vector-db-config`,
    generateText: `${BASE}${API_PREFIX}/generate-text`,
    generateTextStream: `${BASE}${API_PREFIX}/generate-text-stream`,
    cancelGeneration: (responseMessageId: string) => `${BASE}${API_PREFIX}/generations/cancel?responseMessageId=${encodeURIComponent(responseMessageId)}`,
    // Durable-run reattach (reload recovery) + resume (human-in-the-loop reply).
    reattachRun: (runId: string, conversationId: string, fromSeq = 0) =>
        `${BASE}${API_PREFIX}/runs/${encodeURIComponent(runId)}/stream?conversationId=${encodeURIComponent(conversationId)}&fromSeq=${fromSeq}`,
    resumeRun: (runId: string, conversationId: string) =>
        `${BASE}${API_PREFIX}/runs/${encodeURIComponent(runId)}/resume?conversationId=${encodeURIComponent(conversationId)}`,
    getTextGenerationModels: `${BASE}${API_PREFIX}/models`,
    getProviders: `${BASE}${API_PREFIX}/providers`,
    saveAIConfig: `${BASE}${API_PREFIX}/save-ai-config`,
    createInstruction: `${BASE}${API_PREFIX}/instruction`,
    instructionUsage: (instructionId: string) => `${BASE}${API_PREFIX}/instruction/${encodeURIComponent(instructionId)}/usage`,
    getCustomerInstructions: `${BASE}${API_PREFIX}/instructions`,
    instructionDraft: `${BASE}${API_PREFIX}/instruction/draft`,
    instructionTemplates: `${BASE}${API_PREFIX}/instructions/templates`,
    instructionVersion: (instructionId: string, version: number) =>
        `${BASE}${API_PREFIX}/instruction/version?instructionId=${encodeURIComponent(instructionId)}&version=${version}`,
    part: `${BASE}${API_PREFIX}/part`,
    partDraft: `${BASE}${API_PREFIX}/part/draft`,
    parts: `${BASE}${API_PREFIX}/parts`,
    partsSearch: `${BASE}${API_PREFIX}/parts/search`,
    partsShare: `${BASE}${API_PREFIX}/parts/share`,
    partsShared: `${BASE}${API_PREFIX}/parts/shared`,
    partById: (partId: string) => `${BASE}${API_PREFIX}/parts/${encodeURIComponent(partId)}`,
    searchInstructions: `${BASE}${API_PREFIX}/instructions/search`,
    search: `${BASE}${API_PREFIX}/search`,
    getRecentInstructions: `${BASE}${API_PREFIX}/instructions/recent`,
    createConversationTitle: `${BASE}${API_PREFIX}/conversation/title`,
    // A page of a chat, up to `limit` messages: its newest one, or the one before a page's cursor
    getConversation: (conversationId: string, limit: number, cursor?: string) =>
        `${BASE}${API_PREFIX}/chat?conversationId=${encodeURIComponent(conversationId)}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    // A page of its turns as one line each, up to `limit` turns, as getConversation's
    getConversationOutline: (conversationId: string, limit: number, cursor?: string) =>
        `${BASE}${API_PREFIX}/chat?conversationId=${encodeURIComponent(conversationId)}&view=outline&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    conversationShare: `${BASE}${API_PREFIX}/conversation/share`,
    conversationSharedUsers: (conversationId: string) => `${BASE}${API_PREFIX}/conversation/shared?conversationId=${encodeURIComponent(conversationId)}`,
    getCustomerConversations: `${BASE}${API_PREFIX}/conversations`,
    deleteConversation: (conversationId: string) => `${BASE}${API_PREFIX}/conversation/${conversationId}`,
    getPinnedConversations: `${BASE}${API_PREFIX}/conversations/pinned`,
    pinConversation: (conversationId: string) => `${BASE}${API_PREFIX}/conversation/pin?conversationId=${encodeURIComponent(conversationId)}`,
    unpinConversation: (conversationId: string) => `${BASE}${API_PREFIX}/conversation/unpin?conversationId=${encodeURIComponent(conversationId)}`,
    markConversationRead: (conversationId: string) => `${BASE}${API_PREFIX}/conversation/read?conversationId=${encodeURIComponent(conversationId)}`,
    forkConversation: (conversationId: string, messageId: string) =>
        `${BASE}${API_PREFIX}/conversation/fork?conversationId=${encodeURIComponent(conversationId)}&messageId=${encodeURIComponent(messageId)}`,
    getProjects: `${BASE}${API_PREFIX}/projects`,
    getProjectConversations: `${BASE}${API_PREFIX}/projects/conversations`,
    createProject: `${BASE}${API_PREFIX}/project`,
    renameProject: (projectId: string) => `${BASE}${API_PREFIX}/project/rename?projectId=${encodeURIComponent(projectId)}`,
    deleteProject: (projectId: string) => `${BASE}${API_PREFIX}/project?projectId=${encodeURIComponent(projectId)}`,
    assignConversationProject: (conversationId: string, projectId: string) =>
        `${BASE}${API_PREFIX}/conversation/assign-project?conversationId=${encodeURIComponent(conversationId)}&projectId=${encodeURIComponent(projectId)}`,
    unassignConversationProject: (conversationId: string) =>
        `${BASE}${API_PREFIX}/conversation/unassign-project?conversationId=${encodeURIComponent(conversationId)}`,
    getAIUsage: `${BASE}${API_PREFIX}/message/usage`,
    // Cost and Usage settings pages — aggregate per-customer summaries over a date range.
    // usageLlm and usageEmbedding are live; usageVectorDb/usageWebSearch 404 until their
    // instrumentation phases land (the frontend treats that as "not tracked yet", not an
    // error — see getUsageService.ts).
    usageLlm: (from: string, to: string) =>
        `${BASE}${API_PREFIX}/usage/llm?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    usageEmbedding: (from: string, to: string) =>
        `${BASE}${API_PREFIX}/usage/embedding?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    usageVectorDb: (from: string, to: string) =>
        `${BASE}${API_PREFIX}/usage/vector-db?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    usageWebSearch: (from: string, to: string) =>
        `${BASE}${API_PREFIX}/usage/web-search?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    searchUsers: `${BASE}${API_PREFIX}/users/search`,
    reports: `${BASE}${API_PREFIX}/reports`,
    sharedItemOwner: `${BASE}${API_PREFIX}/shared-item/owner`,
    blocks: `${BASE}${API_PREFIX}/blocks`,
    getProfile: `${BASE}${API_PREFIX}/profile`,
    updateUsername: `${BASE}${API_PREFIX}/profile/username`,
    updateDiscoverability: `${BASE}${API_PREFIX}/profile/discoverability`,
    completeOnboarding: `${BASE}${API_PREFIX}/profile/onboarding-completed`,
    aiDataConsent: `${BASE}${API_PREFIX}/profile/ai-data-consent`,
    getCustomerAgents: `${BASE}${API_PREFIX}/agents`,
    versioning: `${BASE}${API_PREFIX}/versioning`,
    getRequestAgents: `${BASE}${API_PREFIX}/request-agents`,
    requestAgentMapping: (requestType: string) => `${BASE}${API_PREFIX}/request-agents/${requestType}`,
    getAgent: (graphId: string) => `${BASE}${API_PREFIX}/agents/${graphId}`,
    agentValidation: (graphId: string) => `${BASE}${API_PREFIX}/agents/${graphId}/validation`,
    agentTestRuns: (graphId: string) => `${BASE}${API_PREFIX}/agents/${encodeURIComponent(graphId)}/test-runs`,
    agentSpec: `${BASE}${API_PREFIX}/agents/spec`,
    agentCheck: `${BASE}${API_PREFIX}/agents/check`,
    agentSpecValidate: `${BASE}${API_PREFIX}/agents/validate`,
    agentSpecImport: `${BASE}${API_PREFIX}/agents/import`,
    agentSpecExport: (graphId: string, format: string) =>
        `${BASE}${API_PREFIX}/agents/${graphId}/export?format=${encodeURIComponent(format)}`,
    helpers: `${BASE}${API_PREFIX}/helpers`,
    helper: (helperId: string) => `${BASE}${API_PREFIX}/helpers/${helperId}`,
    forkAgent: (graphId: string) => `${BASE}${API_PREFIX}/agents/${graphId}/fork`,
    createAgentGraph: `${BASE}${API_PREFIX}/agents/graph`,
    customerTools: `${BASE}${API_PREFIX}/tools`,
    customerTool: (name: string) => `${BASE}${API_PREFIX}/tools/${encodeURIComponent(name)}`,
    customerToolDryRun: (name: string) => `${BASE}${API_PREFIX}/tools/${encodeURIComponent(name)}/dry-run`,
    toolCredentials: `${BASE}${API_PREFIX}/tool-credentials`,
    toolCredentialSealingKey: `${BASE}${API_PREFIX}/tool-credentials/sealing-key`,
    toolCredential: (toolType: string, known: KnownKey = {}) => `${BASE}${API_PREFIX}/tool-credentials/${encodeURIComponent(toolType)}${queryOf(known)}`,
    connectors: `${BASE}${API_PREFIX}/connectors`,
    connectorCatalog: `${BASE}${API_PREFIX}/connectors/catalog`,
    connector: (id: string) => `${BASE}${API_PREFIX}/connectors/${encodeURIComponent(id)}`,
    connectorOpenApiPreview: `${BASE}${API_PREFIX}/connectors/openapi/preview`,
    connectorOpenApiImport: `${BASE}${API_PREFIX}/connectors/openapi/import`,
    connectorMcpDiscover: `${BASE}${API_PREFIX}/connectors/mcp/discover`,
    connectorMcpConnect: `${BASE}${API_PREFIX}/connectors/mcp/connect`,
    localMcpServers: `${BASE}${API_PREFIX}/local-mcp-servers`,
    localMcpServer: (id: string) => `${BASE}${API_PREFIX}/local-mcp-servers/${encodeURIComponent(id)}`,
    codingPreferences: `${BASE}${API_PREFIX}/coding-preferences`,
    codingPreference: (scope: string, id: string) =>
        `${BASE}${API_PREFIX}/coding-preferences/${encodeURIComponent(scope)}/${encodeURIComponent(id)}`,
    developerApiKeys: `${BASE}${API_PREFIX}/developer/api-keys`,
    developerApiKey: (keyId: string) => `${BASE}${API_PREFIX}/developer/api-keys/${keyId}`,
    attachments: `${BASE}${API_PREFIX}/attachments`,
    attachmentUrl: (attachmentId: string) => `${BASE}${API_PREFIX}/attachments/url?attachmentId=${encodeURIComponent(attachmentId)}`,
    activityDetail: (conversationId: string, messageId: string) => `${BASE}${API_PREFIX}/conversation/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/activity-detail`,
    getLearnedFacts: (conversationId: string, messageId: string) => `${BASE}${API_PREFIX}/conversation/learned-facts?conversationId=${encodeURIComponent(conversationId)}&messageId=${encodeURIComponent(messageId)}`,
    // Memory ids look like "MEM#<uuid>": the "#" must be encoded, or the
    // browser drops the rest of the id as a URL fragment.
    memories: `${BASE}${API_PREFIX}/memories`,
    memory: (memoryId: string) => `${BASE}${API_PREFIX}/memories/${encodeURIComponent(memoryId)}`,
    moveMemory: (memoryId: string) => `${BASE}${API_PREFIX}/memories/${encodeURIComponent(memoryId)}/move`,
    copyMemory: (memoryId: string) => `${BASE}${API_PREFIX}/memories/${encodeURIComponent(memoryId)}/copy`,
    memoryUsage: (memoryId: string) => `${BASE}${API_PREFIX}/memories/${encodeURIComponent(memoryId)}/usage`,
    memoryInference: (memoryId: string, runId: string) =>
        `${BASE}${API_PREFIX}/memories/${encodeURIComponent(memoryId)}/inference/${encodeURIComponent(runId)}`,
    // The Macs signed in to the account (UA-633): listed and revoked from Settings › Account.
    devices: `${BASE}${API_PREFIX}/devices`,
    revokeDevice: (deviceId: string) => `${BASE}${API_PREFIX}/devices/${encodeURIComponent(deviceId)}/revoke`,
    deleteAccount: `${BASE}${API_PREFIX}/account`,
    deleteAllCredentials: `${BASE}${API_PREFIX}/credentials`,
    indexedChats: `${BASE}${API_PREFIX}/indexing/chats`,
};
