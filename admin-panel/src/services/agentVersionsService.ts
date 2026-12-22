import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import { DraftState, VersionDetail, VersionHistory } from '../models/agentEditor.models'

/**
 * An agent's versions and the admin's own draft of it. A System agent's go through the admin API,
 * where a commit is recorded as an admin's version with the admin as author and every chat and
 * action that runs the agent picks it up within a minute; the admin account's own agents go
 * through its versioning API, as the web app's do.
 */
export interface AgentRef {
    graphId: string
    system: boolean
}

const url = ({ graphId, system }: AgentRef, path: string) => `${endpoints.agentVersioning(graphId, system)}${path}`

/** Versions newest first, [limit] at a time, below [before] when given, with the admin's draft. */
export function getVersionHistory(agent: AgentRef, before: number | null = null, limit = 50): Promise<VersionHistory> {
    const query = new URLSearchParams({ limit: String(limit), ...(before != null ? { before: String(before) } : {}) })
    return apiFetch<VersionHistory>(url(agent, `/versions?${query}`))
}

export function getVersion<T = unknown>(agent: AgentRef, version: number): Promise<VersionDetail<T>> {
    return apiFetch<VersionDetail<T>>(url(agent, `/versions/${encodeURIComponent(String(version))}`))
}

export function getDraft<T = unknown>(agent: AgentRef): Promise<DraftState<T>> {
    return apiFetch<DraftState<T>>(url(agent, '/draft'))
}

/** Saves the draft over the one at [rev] (none when null); 409 when it was saved elsewhere since. */
export function saveDraft<T>(agent: AgentRef, req: { baseVersion: number; rev: number | null; snapshot: T }): Promise<DraftState<T>> {
    return apiFetch<DraftState<T>>(url(agent, '/draft'), { method: 'PUT', body: req })
}

export function discardDraft(agent: AgentRef, rev?: number | null): Promise<DraftState> {
    return apiFetch<DraftState>(url(agent, `/draft${rev != null ? `?rev=${encodeURIComponent(String(rev))}` : ''}`), { method: 'DELETE' })
}

/** Makes the draft at [rev] the next version, what chats and actions run. */
export function commitDraft(agent: AgentRef, req: { rev: number; message?: string }): Promise<{ version: number }> {
    return apiFetch<{ version: number }>(url(agent, '/commit'), { method: 'POST', body: req })
}

/** Puts [version] into the draft, replacing the one at [rev]. */
export function restoreVersion<T = unknown>(agent: AgentRef, req: { version: number; rev: number | null }): Promise<DraftState<T>> {
    return apiFetch<DraftState<T>>(url(agent, '/restore'), { method: 'POST', body: req })
}
