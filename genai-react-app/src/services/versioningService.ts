import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { FetchRetryOptions, fetchWithRetry } from '../utils/apiUtils'
import { ServerMessageError, serverMessageText } from '../utils/serverMessage'

/** The kinds of item the versioning system keeps, as its API names them. */
export type VersionedType = 'agents' | 'instructions' | 'memories' | 'parts'

/** One version, without its contents. */
export interface VersionSummary {
    version: number
    createdAt: string
    authorId: string
    authorName?: string | null
    /** BASELINE, CREATED, COMMITTED, RESTORED, FORKED, IMPORTED, ADMIN, SYSTEM, LEARNED, PART_UPDATED or PART_REMOVED. */
    reason: string
    message?: string | null
    details?: Record<string, string>
}

/** Your draft of an item, without its contents. */
export interface DraftSummary {
    baseVersion: number
    rev: number
    updatedAt: string
    restoredFrom?: number | null
}

export interface VersionHistory {
    type: VersionedType
    entityId: string
    /** The version chats and the apps run. */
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
    /** The item as text, for comparing two versions. */
    text: string
}

export interface DraftState<T = unknown> {
    publishedVersion: number
    /** None when you have no changes: you edit the published version. */
    draft?: DraftSummary | null
    snapshot?: T | null
    /**
     * The draft is behind the published version only by versions the server
     * made on its own (a part it follows changed): its commit goes on top of
     * the current version instead of being refused.
     */
    rebaseable?: boolean
}

/** A refused versioning request, with the server's code: 409s say something changed since you read it. */
export class VersioningError extends ServerMessageError {
    constructor(message: string, status: number, code?: string, params?: Record<string, string>) {
        super(message, status, code, params)
        this.name = 'VersioningError'
    }
}

const itemUrl = (type: VersionedType, id: string) =>
    `${endpoints.versioning}/${type}/${encodeURIComponent(id)}`

async function call<T>(token: string, url: string, init: FetchRetryOptions, what: string): Promise<T> {
    const response = await fetchWithRetry(url, {
        ...init,
        headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${token}` },
    })
    if (!response.ok) {
        const body = await response.json().catch(() => ({}))
        throw new VersioningError(
            serverMessageText(body, `${what} failed: ${response.status} ${response.statusText}`),
            response.status,
            typeof body?.code === 'string' ? body.code : undefined,
            body?.params ?? undefined,
        )
    }
    return (await response.json()) as T
}

/** An item's versions, newest first, [limit] at a time, below [before] when given. */
export function getVersionHistory(token: string, type: VersionedType, id: string, before?: number | null, limit = 50) {
    const query = new URLSearchParams({ limit: String(limit) })
    if (before != null) query.set('before', String(before))
    return call<VersionHistory>(token, `${itemUrl(type, id)}/versions?${query}`, { method: HttpMethod.GET }, 'Version history')
}

export function getVersion<T = unknown>(token: string, type: VersionedType, id: string, version: number) {
    return call<VersionDetail<T>>(token, `${itemUrl(type, id)}/versions/${version}`, { method: HttpMethod.GET }, 'Version')
}

export function getDraft<T = unknown>(token: string, type: VersionedType, id: string) {
    return call<DraftState<T>>(token, `${itemUrl(type, id)}/draft`, { method: HttpMethod.GET }, 'Draft')
}

/** Saves your draft over the one at [rev] (none when null); 409 when it was saved elsewhere since. */
export function saveDraft<T>(token: string, type: VersionedType, id: string, req: { baseVersion: number; rev: number | null; snapshot: T }) {
    return call<DraftState<T>>(token, `${itemUrl(type, id)}/draft`, { method: HttpMethod.PUT, safeToRepeat: 'draft-save', body: JSON.stringify(req) }, 'Save draft')
}

export function discardDraft(token: string, type: VersionedType, id: string, rev?: number | null) {
    const query = rev != null ? `?rev=${rev}` : ''
    return call<DraftState>(token, `${itemUrl(type, id)}/draft${query}`, { method: HttpMethod.DELETE }, 'Discard draft')
}

/** Makes your draft at [rev] the next version, what chats and the apps run. */
export function commitDraft(token: string, type: VersionedType, id: string, req: { rev: number; message?: string }) {
    return call<{ version: number }>(token, `${itemUrl(type, id)}/commit`, { method: HttpMethod.POST, body: JSON.stringify(req) }, 'Commit')
}

/** Puts [version] into your draft, replacing the one at [rev]. */
export function restoreVersion<T = unknown>(token: string, type: VersionedType, id: string, req: { version: number; rev: number | null }) {
    return call<DraftState<T>>(token, `${itemUrl(type, id)}/restore`, { method: HttpMethod.POST, body: JSON.stringify(req) }, 'Restore')
}
