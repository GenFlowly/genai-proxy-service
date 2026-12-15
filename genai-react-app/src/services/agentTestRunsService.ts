import { endpoints } from '../config/endpoints'
import { HttpMethod } from '../constants/http'
import { fetchWithRetry } from '../utils/apiUtils'
import { serverMessageText } from '../utils/serverMessage'

/** A test run kept with its agent: what was asked, what ran it and how it went. */
export interface SavedTestRun {
    /** The run's key within its agent. */
    id: string
    graphId: string
    question: string
    /** The agent version it ran. */
    version: number
    /** It ran your draft, which started from [version]. */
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

/** A saved run with its response and activity log, as it ran. */
export interface SavedTestRunDetail {
    run: SavedTestRun
    response: string
    activity: unknown[]
    error?: string | null
    stopReason?: string | null
}

async function call<T>(token: string, url: string, method: string, what: string): Promise<T | null> {
    const response = await fetchWithRetry(url, { method, headers: { Authorization: `Bearer ${token}` } })
    if (!response.ok) {
        const body = await response.json().catch(() => ({}))
        throw new Error(serverMessageText(body, `${what} failed: ${response.status} ${response.statusText}`))
    }
    return response.status === 204 ? null : ((await response.json()) as T)
}

/** Your saved test runs of an agent, newest first. */
export async function listTestRuns(token: string, graphId: string): Promise<SavedTestRun[]> {
    const body = await call<{ runs: SavedTestRun[] }>(token, endpoints.agentTestRuns(graphId), HttpMethod.GET, 'Test runs')
    return body?.runs ?? []
}

export async function getTestRun(token: string, graphId: string, id: string): Promise<SavedTestRunDetail> {
    const body = await call<SavedTestRunDetail>(token, `${endpoints.agentTestRuns(graphId)}/${encodeURIComponent(id)}`, HttpMethod.GET, 'Test run')
    if (!body) throw new Error('Test run failed: empty answer')
    return body
}

export async function deleteTestRun(token: string, graphId: string, id: string): Promise<void> {
    await call(token, `${endpoints.agentTestRuns(graphId)}/${encodeURIComponent(id)}`, HttpMethod.DELETE, 'Delete test run')
}

/** Deletes all your test runs of an agent; how many there were. */
export async function deleteAllTestRuns(token: string, graphId: string): Promise<number> {
    const body = await call<{ deleted: number }>(token, endpoints.agentTestRuns(graphId), HttpMethod.DELETE, 'Delete test runs')
    return body?.deleted ?? 0
}
