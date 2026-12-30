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

/**
 * An agent whose LLM step hands over to a Coding agent step. The step makes it a Code agent
 * whatever its row says, so the stored category here is a stale one.
 */
export const codingAgent = {
    ...titleAgent,
    graphId: 'GRPCODE',
    name: 'Repo fixer',
    edges: JSON.stringify({ edges: [{ from: 'n1', to: 'code' }, { from: 'code', to: '__end__' }], conditional_edges: [] }),
    nodes: [
        generationNode,
        { nodeId: 'code', nodeType: 'CODING_AGENT', name: 'Fix it', config: JSON.stringify({ agent: 'claude-code', workspace: 'genflowly' }) },
    ],
    category: 'CONVERSATION',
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

export const freeCaps = { usdPerDay: 1, usdPerMonth: 10, requestsPerDay: 200 }

const paygoUsage = (usdToday: number, usdMonth: number, requestsToday: number, limitReached: string | null = null) => ({
    usdToday,
    usdMonth,
    requestsToday,
    caps: freeCaps,
    resetsAt: '2026-12-17T00:00:00Z',
    dayResetsAt: '2026-12-17T00:00:00Z',
    monthResetsAt: '2027-01-01T00:00:00Z',
    limitReached,
})

/** A PAYGO FREE customer at the daily dollar cap. */
export const freeCustomer = {
    customerId: 'CU20EA760EBA18',
    clients: ['REACT_APP'],
    email: 'steven@privaterelay.appleid.com',
    username: 'nkrt',
    createdAt: '2026-09-03T10:00:00Z',
    accountClass: 'PAYGO',
    tier: 'FREE',
    matchedBy: 'email',
    usage: paygoUsage(1, 6.42, 214, 'daily_usd'),
}

export const paidCustomer = {
    customerId: 'CU0F31A2C9D7E4',
    clients: ['REACT_APP'],
    email: 'mia.chen@example.com',
    accountClass: 'PAYGO',
    tier: 'PAID',
    matchedBy: 'username',
    usage: paygoUsage(3.18, 41.9, 12),
}

export const byokCustomer = {
    customerId: 'CU7B19F0C2D4A6',
    clients: ['REACT_APP', 'ADMIN_PANEL'],
    email: 'alex@genflowly.com',
    accountClass: 'BYOK',
    matchedBy: 'customerId',
    usage: null,
}

/** One customer's usage between [from] and [to]: two vendors on LLM, one with its own buckets. */
export function customerUsage(customerId: string, from: string, to: string) {
    return {
        customerId,
        from,
        to,
        totals: {
            costUsd: 6.73,
            llmCostUsd: 5.9,
            embeddingCostUsd: 0.52,
            webSearchCostUsd: 0.31,
            llmRequests: 214,
            llmTokens: 4_416_000,
            embeddingCalls: 1_184,
            embeddingTokens: 9_600_000,
            vectorDbOperations: 2_610,
            webSearches: 39,
            webSearchCredits: 47,
        },
        llm: [
            {
                vendor: 'openai', model: 'gpt-5.4-nano', requests: 98, inputTokens: 1_840_000, outputTokens: 212_000, totalTokens: 2_052_000,
                cacheReadTokens: 640_000, cacheWriteTokens: 0, reasoningTokens: 38_000, audioInputTokens: 0, audioOutputTokens: 0,
                extra: { accepted_prediction_tokens: 1_204, rejected_prediction_tokens: 311 }, costUsd: 1.02, reasoningCostUsd: 0.01,
            },
            {
                vendor: 'openai', model: 'gpt-realtime-2.1', requests: 14, inputTokens: 96_000, outputTokens: 31_000, totalTokens: 127_000,
                cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, audioInputTokens: 88_000, audioOutputTokens: 54_000,
                extra: {}, costUsd: 2.11, reasoningCostUsd: 0,
            },
            {
                vendor: 'anthropic', model: 'claude-sonnet-5-5', requests: 102, inputTokens: 910_000, outputTokens: 118_000, totalTokens: 1_028_000,
                cacheReadTokens: 402_000, cacheWriteTokens: 96_000, reasoningTokens: 0, audioInputTokens: 0, audioOutputTokens: 0,
                extra: { cache_5m: 96_000 }, costUsd: 2.77, reasoningCostUsd: 0,
            },
        ],
        embeddings: [
            { vendor: 'voyage', model: 'voyage-3.5-lite', calls: 912, tokens: 7_600_000, costUsd: 0.3 },
            { vendor: 'openai', model: 'text-embedding-3-small', calls: 272, tokens: 2_000_000, costUsd: 0.22 },
        ],
        vectorDb: [
            { vendor: 'zilliz', operation: 'search', count: 1_842 },
            { vendor: 'zilliz', operation: 'insert', count: 768 },
        ],
        webSearch: [
            { vendor: 'tavily', depth: 'basic', searches: 31, credits: 31, costUsd: 0.25, isEstimate: true },
            { vendor: 'tavily', depth: 'advanced', searches: 8, credits: 16, costUsd: 0.06, isEstimate: true },
        ],
        byDay: [
            { date: to, category: 'llm', count: 20, tokens: 400_000, costUsd: 0.5 },
            { date: to, category: 'embedding', count: 100, tokens: 800_000, costUsd: 0.04 },
            { date: to, category: 'vector_db', count: 200 },
        ],
        extraBuckets: ['accepted_prediction_tokens', 'cache_5m', 'rejected_prediction_tokens'],
    }
}

/** The vendor allowlist as the proxy answers it: OpenAI visible with two of its models picked, Anthropic hidden, Groq visible with every model. */
export const vendorAllowlist = {
    configured: true,
    updatedAt: '2026-12-09T10:00:00Z',
    updatedBy: 'CUADMIN',
    vendors: [
        { id: 'openai', displayName: 'OpenAI', native: true, allowed: true, models: ['gpt-5.4', 'gpt-5.4-mini'], modelCount: 4, pricingUrl: 'https://openai.com/api/pricing/' },
        { id: 'anthropic', displayName: 'Anthropic', native: true, allowed: false, models: [], modelCount: 2, pricingUrl: 'https://docs.claude.com/en/docs/about-claude/pricing' },
        { id: 'groq', displayName: 'Groq', native: false, allowed: true, models: [], modelCount: 1, pricingUrl: null },
    ],
}

/** Each vendor's catalog models with their rates, as GET /admin/vendor-allowlist/models answers. */
export const vendorModels: Record<string, unknown[]> = {
    openai: [
        { name: 'gpt-5.4', supportsTools: true, supportsVision: true, supportsPdfInput: true, maxInputTokens: 1_050_000, inputCostPerMTok: 2.5, outputCostPerMTok: 15 },
        { name: 'gpt-5.4-mini', supportsTools: true, supportsVision: true, supportsPdfInput: false, maxInputTokens: 400_000, inputCostPerMTok: 0.25, outputCostPerMTok: 2 },
        { name: 'gpt-4o-2024-08-06', supportsTools: true, supportsVision: true, supportsPdfInput: false, maxInputTokens: 128_000, inputCostPerMTok: 2.5, outputCostPerMTok: 10 },
        { name: 'gpt-4', supportsTools: true, supportsVision: false, supportsPdfInput: false, maxInputTokens: 8_192, inputCostPerMTok: 30, outputCostPerMTok: 60 },
    ],
    anthropic: [
        { name: 'claude-opus-5-5', supportsTools: true, supportsVision: true, supportsPdfInput: true, maxInputTokens: 1_000_000, inputCostPerMTok: 5, outputCostPerMTok: 25 },
        { name: 'claude-haiku-5-5', supportsTools: true, supportsVision: true, supportsPdfInput: true, maxInputTokens: 1_000_000, inputCostPerMTok: 0.1, outputCostPerMTok: 0.5 },
    ],
    groq: [
        { name: 'llama-4', supportsTools: true, supportsVision: false, supportsPdfInput: false, maxInputTokens: 131_072, inputCostPerMTok: null, outputCostPerMTok: null },
    ],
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
        'GET /api/v1/admin/vendor-allowlist': { body: vendorAllowlist },
        'GET /api/v1/admin/vendor-allowlist/models': ({ url }) => {
            const vendor = url.searchParams.get('vendor') ?? ''
            const models = vendorModels[vendor]
            return models
                ? { body: { vendor, models, ratesAsOf: '2026-12-15T06:00:00Z' } }
                : { status: 400, body: { error: `Unknown vendor id(s): ${vendor}`, code: 'ADMIN_VENDOR_IDS_UNKNOWN', params: { vendorIds: vendor } } }
        },
        'GET /api/v1/admin/paygo-limits': {
            body: { enabled: true, free: freeCaps, defaults: freeCaps, configured: true, updatedAt: '2026-12-15T10:00:00Z', updatedBy: 'CUADMIN' },
        },
        'GET /api/v1/admin/customers/lookup': ({ url }) => {
            const q = (url.searchParams.get('q') ?? '').toLowerCase()
            const all = [freeCustomer, paidCustomer, byokCustomer]
            return { body: { customers: all.filter((customer) => customer.email === q || customer.customerId.toLowerCase() === q) } }
        },
        'GET /api/v1/admin/customers/usage': ({ url }) => ({
            body: customerUsage(url.searchParams.get('customerId') ?? '', url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? ''),
            headers: { ETag: '"usage:test"' },
        }),
        [`GET /api/v1/admin/customers/${freeCustomer.customerId}/index`]: { body: { setUp: false, olderItemsUndecided: false } },
        'GET /api/v1/admin/usage-rate-card': { body: { rates: [{ category: 'web_search', rateKey: 'basic', usdRate: 0.008 }] } },
        'GET /api/v1/instructions': {
            body: {
                instructions: [
                    { id: 'INS1', name: 'Persona creator', version: 2, instruction: 'You are a persona designer.', role: 'OWNER' },
                ],
            },
        },
        'GET /api/v1/versioning/instructions/INS1/versions': {
            body: {
                publishedVersion: 2,
                versions: [
                    { version: 2, createdAt: '2026-12-12T10:00:00Z', authorId: 'CUADMIN', reason: 'COMMITTED' },
                    { version: 1, createdAt: '2026-12-11T10:00:00Z', authorId: 'CUADMIN', reason: 'CREATED' },
                ],
            },
        },
        'GET /api/v1/versioning/instructions/INS1/versions/1': {
            body: {
                summary: { version: 1, createdAt: '2026-12-11T10:00:00Z', authorId: 'CUADMIN', reason: 'CREATED' },
                snapshot: { name: 'Persona creator', instruction: 'First draft.', blocks: [{ type: 'text', text: 'First draft.' }], frozen: {} },
                text: 'Persona creator\n\nFirst draft.',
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
