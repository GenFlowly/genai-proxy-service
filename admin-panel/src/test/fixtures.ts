import type { MockResponse, MockRoute } from './fetchMock'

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

const totals = (costUsd: number, inputTokens = 0, outputTokens = 0, requestCount = 0) => ({
    inputTokens,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requestCount,
    costUsd,
})

export type KeyFixture = { keyId: string; label: string; aiVendor: string } & Record<string, unknown>

/** A platform key as the admin list shows it; [overrides] set what a test is about. */
export function systemKey(overrides: KeyFixture): KeyFixture {
    return {
        kind: 'LLM',
        keyLast4: '4f2a',
        tier: 'FREE',
        status: 'ACTIVE',
        validatedAt: '2026-12-15T06:00:00Z',
        lastUsedAt: '2026-12-15T09:00:00Z',
        createdAt: '2026-12-02T10:00:00Z',
        createdBy: 'CUADMIN',
        usage: { last30Days: totals(84.2, 3_000_000, 600_000, 12_480), monthToDate: totals(41.05, 1_400_000, 300_000, 6_000) },
        ...overrides,
    }
}

export const openaiFreeKey = systemKey({ keyId: 'SAK0a1b2c3d4e5f', label: 'openai-free-01', aiVendor: 'openai', lockedModel: 'gpt-5.4-nano' })

export const voyageFreeKey = systemKey({
    keyId: 'SAK1a1b2c3d4e5f',
    kind: 'EMBEDDING',
    label: 'voyage-free-01',
    aiVendor: 'voyage',
    keyLast4: 'c81e',
    lockedModel: 'voyage-3.5-lite',
    usage: { last30Days: totals(2.47, 41_200_000, 0, 8_910), monthToDate: totals(1.12, 18_600_000, 0, 4_000) },
})

/** GET /admin/system-api-keys?kind=: [keys] grouped by vendor, as the proxy answers. */
export function keyList(kind: string, keys: KeyFixture[]): MockResponse {
    const vendors = [...new Set(keys.map((key) => key.aiVendor))].sort()
    return { body: { kinds: [{ kind, vendors: vendors.map((aiVendor) => ({ aiVendor, keys: keys.filter((key) => key.aiVendor === aiVendor) })) }] } }
}

/** A working backend for every page the panel has today. */
export function adminRoutes(): Record<string, MockRoute> {
    return {
        'POST /api/v1/onboard': { body: { customerId: 'CUADMIN' } },
        'GET /api/v1/admin/reports?status=OPEN&limit=1': { body: { reports: [openReport], openCount: 3 } },
        'GET /api/v1/admin/reports': { body: { reports: [openReport], openCount: 3 } },
        'GET /api/v1/admin/system-api-keys?kind=LLM': keyList('LLM', [openaiFreeKey]),
        'GET /api/v1/admin/system-api-keys?kind=EMBEDDING': keyList('EMBEDDING', [voyageFreeKey]),
        'GET /api/v1/admin/system-api-keys/models': { body: { aiVendor: 'OPENAI', models: ['gpt-5.4-nano'] } },
        'GET /api/v1/providers': {
            body: {
                providers: [
                    { id: 'openai', displayName: 'OpenAI', native: true, models: [{ name: 'gpt-5.4-nano' }, { name: 'gpt-5.4' }] },
                    { id: 'anthropic', displayName: 'Anthropic', native: true, models: [{ name: 'claude-sonnet-5-5' }] },
                ],
            },
        },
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
