export type AccountClass = 'BYOK' | 'PAYGO'
export type AccountTier = 'FREE' | 'PAID'

/** The FREE tier's caps: LLM and embedding usage together, per UTC day and month. */
export interface FreeCaps {
    usdPerDay: number
    usdPerMonth: number
    requestsPerDay: number
}

/** GET and PUT /admin/paygo-limits. */
export interface PaygoLimitsResponse {
    /** Whether PAYGO is on. Off, every customer uses their own keys with no limits, and no class, tier or cap can be changed. */
    enabled: boolean
    /** The caps in force. */
    free: FreeCaps
    /** The caps that apply while no admin has saved any. */
    defaults: FreeCaps
    /** False while the defaults apply. */
    configured: boolean
    /** UTC ISO-8601. */
    updatedAt?: string | null
    /** The admin's customer id. */
    updatedBy?: string | null
}

/** Which cap a FREE customer reached. */
export type CapName = 'daily_usd' | 'monthly_usd' | 'daily_requests'

/** A customer's usage against the FREE caps, counted in UTC days and months. Times are UTC ISO-8601. */
export interface PaygoUsage {
    usdToday: number
    usdMonth: number
    requestsToday: number
    caps: FreeCaps
    /** When the customer can run again: the reached cap's reset, else the next daily reset. */
    resetsAt: string
    dayResetsAt: string
    monthResetsAt: string
    /** Only for PAYGO FREE, and null under every cap. */
    limitReached?: CapName | null
}

/** One customer the lookup found. */
export interface AdminCustomer {
    customerId: string
    /** The apps this customer signs in to (REACT_APP, ADMIN_PANEL). */
    clients: string[]
    email?: string | null
    username?: string | null
    /** UTC ISO-8601; absent on old rows. */
    createdAt?: string | null
    /** Null until the class migration reaches the account. */
    accountClass?: AccountClass | null
    tier?: AccountTier | null
    matchedBy: 'email' | 'username' | 'customerId'
    /** Null when the counters could not be read. */
    usage?: PaygoUsage | null
}

export interface AdminCustomerLookupResponse {
    customers: AdminCustomer[]
}

/** PATCH /admin/customers?customerId=: at least one field. */
export interface PatchAdminCustomerRequest {
    accountClass?: AccountClass
    tier?: AccountTier
}

export interface AdminCustomerClassResponse {
    customerId: string
    accountClass?: AccountClass | null
    tier?: AccountTier | null
    /** How many of the customer's profile rows took the change. */
    updatedRows: number
}

export interface AdminUsageTotals {
    /** LLM + embeddings + the web search estimate. */
    costUsd: number
    llmCostUsd: number
    embeddingCostUsd: number
    /** An estimate from the rate card, never a vendor bill. */
    webSearchCostUsd: number
    llmRequests: number
    llmTokens: number
    embeddingCalls: number
    embeddingTokens: number
    vectorDbOperations: number
    webSearches: number
    webSearchCredits: number
}

/** Every bucket of one LLM vendor and model. Cache, reasoning and audio tokens are parts of input or output. */
export interface AdminLlmUsage {
    vendor: string
    model: string
    requests: number
    inputTokens: number
    outputTokens: number
    totalTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    reasoningTokens: number
    audioInputTokens: number
    audioOutputTokens: number
    /** The vendor-named buckets, by the vendor's own name. */
    extra: Record<string, number>
    costUsd: number
    reasoningCostUsd: number
}

export interface AdminEmbeddingUsage {
    vendor: string
    model: string
    calls: number
    tokens: number
    costUsd: number
}

/** One vector DB operation and how often it ran; no dollars. */
export interface AdminVectorDbUsage {
    vendor: string
    operation: string
    count: number
}

export interface AdminWebSearchUsage {
    vendor: string
    depth: string
    searches: number
    credits: number
    /** Credits × the rate card's rate for the depth. */
    costUsd: number
    isEstimate?: boolean
}

/** One UTC date of one category: requests, calls, operations or searches; tokens for llm and embedding; no dollars for vector_db. */
export interface AdminUsageDay {
    date: string
    category: 'llm' | 'embedding' | 'vector_db' | 'web_search' | string
    count: number
    tokens?: number | null
    costUsd?: number | null
}

/** GET /admin/customers/usage: one customer's usage between two UTC dates, both included. */
export interface AdminCustomerUsageResponse {
    customerId: string
    from: string
    to: string
    totals: AdminUsageTotals
    llm: AdminLlmUsage[]
    embeddings: AdminEmbeddingUsage[]
    vectorDb: AdminVectorDbUsage[]
    webSearch: AdminWebSearchUsage[]
    byDay: AdminUsageDay[]
    /** Every vendor-named bucket in [llm], sorted. */
    extraBuckets: string[]
}

export type IndexKind = 'conversation' | 'memory' | 'instruction' | 'part'

export interface IndexKindStatus {
    mode: 'sync' | 'batch'
    /** Items that wait, here and in a job at the vendor. */
    pending: number
    submitted: number
    /** Those of them that should be done by now. */
    overdue: number
    /** Items given up; a reindex tries them again. */
    parked: number
    /** Since when the oldest waiting one waits (UTC ISO-8601). */
    oldestAt?: string | null
}

export type IndexWorker = 'sweep' | 'poll' | 'embed_pending'

export interface IndexWorkerRun {
    at: string
    result: 'done' | 'stopped' | 'failed' | 'not_configured' | string
    code?: string | null
}

export interface IndexStatus {
    /** When the index was asked (UTC ISO-8601). */
    at: string
    kinds: Record<IndexKind, IndexKindStatus>
    /** Why nothing is tried for the customer now: a word for their vendor's reason, a class name for their vector DB's. */
    holds: { code: string, waits: number, until: string }[]
    /** Each worker's last run; null before its first. */
    workers: Record<IndexWorker, IndexWorkerRun | null>
}

/** GET /admin/customers/{id}/index. */
export interface AdminCustomerIndexResponse {
    /** Whether this stage has an index. */
    setUp: boolean
    /** They haven't chosen to embed their items of another model's family again; until then nobody can start a reindex. */
    olderItemsUndecided: boolean
    status?: IndexStatus | null
}
