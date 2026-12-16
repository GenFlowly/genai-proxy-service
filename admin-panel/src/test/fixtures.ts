import type { MockRoute } from './fetchMock'

const generationNode = {
    nodeId: 'n1',
    nodeType: 'GENERATION',
    name: 'Make title',
    config: JSON.stringify({ instruction_id: 'INS1', input_template: '{{prompt}}', output_format: 'text' }),
}

export const titleAgent = {
    graphId: 'GRPTITLE',
    name: 'Title maker',
    isDefault: false,
    entryPoint: 'n1',
    maxIterations: 1,
    edges: '[]',
    nodes: [generationNode],
    category: 'TITLE_CREATOR',
    createdAt: '2026-11-28T10:00:00Z',
    updatedAt: '2026-11-28T10:00:00Z',
}

export const defaultGraph = {
    graphId: 'GRPDEFAULT',
    name: 'Agent Loop v3',
    isDefault: true,
    entryPoint: 'n1',
    maxIterations: 8,
    edges: '[]',
    layout: null,
    nodes: [{ nodeId: 'n1', nodeType: 'GENERATION', name: 'Agent', config: '{}' }],
    createdAt: '2026-12-12T10:00:00Z',
    updatedAt: '2026-12-12T10:00:00Z',
}

export const openReport = {
    entityId: 'CONV8A2F1C9D4E',
    entityType: 'CONVERSATION',
    title: 'Trip planning for Lisbon',
    ownerUsername: 'mira_k',
    reporterCustomerId: 'CUREPORTER',
    reporterUsername: 'dan.ro',
    reason: 'HARASSMENT',
    contentSnapshot: 'User: plan 3 days in Lisbon',
    status: 'OPEN',
    createdAt: '2026-12-11T14:32:00Z',
}

/** A working backend for every page the panel has today. */
export function adminRoutes(): Record<string, MockRoute> {
    return {
        'POST /api/v1/onboard': { body: { customerId: 'CUADMIN' } },
        'GET /api/v1/admin/reports?status=OPEN&limit=1': { body: { reports: [openReport], openCount: 3 } },
        'GET /api/v1/admin/reports': { body: { reports: [openReport], openCount: 3 } },
        'GET /api/v1/admin/system-api-keys': {
            body: {
                apiKeyStatuses: [
                    { aiVendor: 'OPENAI', isAPIKeyValid: true, status: 'API key is valid', selectedModel: 'gpt-5.4-nano', priority: 1 },
                ],
            },
        },
        'GET /api/v1/admin/system-api-keys/models': { body: { aiVendor: 'OPENAI', models: ['gpt-5.4-nano'] } },
        'GET /api/v1/admin/vendor-allowlist': {
            body: {
                configured: true,
                vendors: [
                    { id: 'openai', displayName: 'OpenAI', native: true, allowed: true },
                    { id: 'anthropic', displayName: 'Anthropic', native: true, allowed: false },
                ],
            },
        },
        'GET /api/v1/admin/usage-rate-card': { body: { rates: [{ category: 'web_search', rateKey: 'basic', usdRate: 0.008 }] } },
        'GET /api/v1/instructions': {
            body: {
                instructions: [
                    { id: 'INS1', name: 'Persona creator', version: 2, instruction: 'You are a persona designer.', role: 'OWNER' },
                    { id: 'INS1', name: 'Persona creator', version: 1, instruction: 'First draft.', role: 'OWNER' },
                ],
            },
        },
        'GET /api/v1/agents': { body: { agents: [titleAgent] } },
        'GET /api/v1/agents/GRPTITLE': { body: titleAgent },
        'GET /api/v1/admin/default-graph': { body: defaultGraph },
        'GET /api/v1/admin/request-agent-map': {
            body: {
                entries: [
                    {
                        requestType: 'CONVERSATION_TITLE',
                        displayName: 'Conversation Title Generation',
                        effectiveSource: 'DDB',
                        ddbEntry: { scope: 'SYSTEM', requestType: 'CONVERSATION_TITLE', mapKey: 'title', graphId: 'GRPTITLE', enabled: true },
                    },
                ],
            },
        },
    }
}
