import type { ReadableKeys } from '@genflowly/component-library'

// Mirrors of the backend DTOs in genai-proxy-server models/api/ for what the agent editor reads
// besides the agent: its versions and the admin's draft (/api/v1/admin/agents/{graphId}/... for a
// System agent, /api/v1/versioning/agents/{graphId}/... for the admin account's own), its check
// and its Try it runs.

/** One version, without its contents. */
export interface VersionSummary {
    version: number
    createdAt: string
    authorId: string
    authorName?: string | null
    /** BASELINE, CREATED, COMMITTED, RESTORED, FORKED, IMPORTED, ADMIN, SYSTEM or LEARNED. */
    reason: string
    message?: string | null
    details?: Record<string, string>
}

/** The admin's draft of an agent, without its contents. */
export interface DraftSummary {
    baseVersion: number
    rev: number
    updatedAt: string
    restoredFrom?: number | null
}

export interface VersionHistory {
    publishedVersion: number
    /** Newest first. */
    versions: VersionSummary[]
    /** Pass as `before` for the next page; none when there is no older one. */
    nextBefore?: number | null
    draft?: DraftSummary | null
}

export interface VersionDetail<T = unknown> {
    summary: VersionSummary
    snapshot: T
    /** The agent as spec text, for comparing two versions. */
    text: string
}

export interface DraftState<T = unknown> {
    publishedVersion: number
    /** None when the admin has no changes: they edit the published version. */
    draft?: DraftSummary | null
    snapshot?: T | null
}

/** An agent as one of its versions keeps it: the editor's graph and its category. */
export interface AgentSnapshot {
    name: string
    category?: string | null
    maxIterations: number
    inputName?: string | null
    entryPoint: string
    edges: string
    layout?: string | null
    nodes: { nodeId: string; nodeType: string; name: string; config: string }[]
}

/** GET /agents/{graphId}/validation and POST /agents/check: what each step can read. */
export interface AgentValidationResponse {
    valid: boolean
    readableKeys: ReadableKeys
}

/** A Try it run kept with its agent: what was asked, what ran it and how it went. */
export interface SavedTestRun {
    /** The run's key within its agent. */
    id: string
    graphId: string
    question: string
    /** The agent version it ran. */
    version: number
    /** It ran the admin's draft, which started from [version]. */
    draft: boolean
    vendor: string
    model: string
    startedAt: string
    durationMs?: number | null
    status: 'done' | 'stopped' | 'failed'
    inputTokens?: number | null
    outputTokens?: number | null
    costUsd?: number | null
}

/** A kept run with its response and activity log, as it ran. */
export interface SavedTestRunDetail {
    run: SavedTestRun
    response: string
    activity: unknown[]
    error?: string | null
    stopReason?: string | null
}
