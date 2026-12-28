import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { CreatedDraftResponse } from '../models/instruction.models'
import {
    CreatePartDraftRequest,
    CreatePartRequest,
    PartFollowersResponse,
    PartListResponse,
    PartResponse,
    PartScope,
    PartSnapshot,
} from '../models/part.models'
import { SearchUserResponse } from '../models/user.models'
import { fetchWithRetry } from '../utils/apiUtils'
import { serverMessageErrorFrom } from '../utils/serverMessage'
import { moderationErrorFrom } from './moderationService'
import { accessOf, startChange } from '../utils/changeOrder'

const authHeaders = (token: string, body = false): HeadersInit => ({
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    Authorization: `Bearer ${token}`,
})

/** The parts in one list: the caller's own, the ones shared with them by name, the Library, or all of them. */
export async function listParts(token: string, scope: PartScope, page: { cursor?: string | null; limit?: number } = {}): Promise<PartListResponse> {
    const query = new URLSearchParams({ scope })
    if (page.cursor) query.set('cursor', page.cursor)
    if (page.limit != null) query.set('limit', String(page.limit))
    const response = await fetchWithRetry(`${endpoints.parts}?${query}`, { method: HttpMethod.GET, headers: authHeaders(token) })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'List parts failed')
    return (await response.json()) as PartListResponse
}

/** The parts in one list that match a search: semantic over what the caller may see, with a keyword fallback. */
export async function searchParts(token: string, query: string, scope: PartScope, limit?: number): Promise<PartListResponse> {
    const params = new URLSearchParams({ q: query, scope })
    if (limit != null) params.set('limit', String(limit))
    const response = await fetchWithRetry(`${endpoints.partsSearch}?${params}`, { method: HttpMethod.GET, headers: authHeaders(token) })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Search parts failed')
    return (await response.json()) as PartListResponse
}

/** A part's latest version. */
export async function getPart(token: string, partId: string): Promise<PartResponse> {
    const response = await fetchWithRetry(endpoints.partById(partId), { method: HttpMethod.GET, headers: authHeaders(token) })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Get part failed')
    return (await response.json()) as PartResponse
}

/** One version of a part. */
export async function getPartVersion(token: string, partId: string, version: number): Promise<PartResponse> {
    const response = await fetchWithRetry(`${endpoints.partById(partId)}/version?version=${version}`, { method: HttpMethod.GET, headers: authHeaders(token) })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Get part version failed')
    return (await response.json()) as PartResponse
}

/** A new part's v1 at once: Make this a part, or a New part box with a name and text. */
export async function createPart(token: string, request: CreatePartRequest): Promise<PartResponse> {
    const response = await fetchWithRetry(endpoints.part, {
        method: HttpMethod.POST,
        headers: authHeaders(token, true),
        body: JSON.stringify(request),
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Create part failed')
    return (await response.json()) as PartResponse
}

/** A new part as its creator's draft alone, before its first commit (version 0). */
export async function createPartDraft(token: string, request: CreatePartDraftRequest = {}): Promise<CreatedDraftResponse> {
    const response = await fetchWithRetry(endpoints.partDraft, {
        method: HttpMethod.POST,
        background: true,
        headers: authHeaders(token, true),
        body: JSON.stringify(request),
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Create part draft failed')
    return (await response.json()) as CreatedDraftResponse
}

/**
 * The part of the caller's own that a create of [sent] made without an answer: it holds the same and isn't one of
 * [listedBefore]; [draft] for one that is only their draft. Null when there is none among their newest.
 */
export async function findCreatedPart(
    token: string, sent: PartSnapshot, listedBefore: ReadonlySet<string>, draft: boolean,
): Promise<PartResponse | null> {
    const { parts } = await listParts(token, 'mine')
    return parts.find(part => (part.version === 0) === draft && !listedBefore.has(part.id)
        && part.name === sent.name && part.text === sent.text) ?? null
}

/** The instructions that use a part, as far as the caller may see them. */
export async function getPartFollowers(token: string, partId: string): Promise<PartFollowersResponse> {
    const response = await fetchWithRetry(`${endpoints.partById(partId)}/followers`, { method: HttpMethod.GET, headers: authHeaders(token) })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Get part followers failed')
    return (await response.json()) as PartFollowersResponse
}

/**
 * Deletes a part; its creator's only. 409 PART_IN_USE (with `params.names`)
 * while an instruction the creator can't edit uses it; `freezeOwn` turns the
 * boxes in the creator's own instructions into their text first.
 */
export async function deletePart(token: string, partId: string, freezeOwn = false): Promise<void> {
    const response = await fetchWithRetry(`${endpoints.partById(partId)}${freezeOwn ? '?freezeOwn=true' : ''}`, {
        method: HttpMethod.DELETE,
        headers: authHeaders(token),
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Delete part failed')
}

/** Shares a part with a person, or with PUBLIC (the Library), as an instruction is shared. */
export async function sharePart(token: string, partId: string, targetCustomerId: string, role: 'VIEW' | 'EDIT' = 'VIEW'): Promise<void> {
    const response = await fetchWithRetry(endpoints.partsShare, {
        method: HttpMethod.POST,
        safeToRepeat: 'share',
        changes: startChange(accessOf('part', partId, targetCustomerId)),
        headers: authHeaders(token, true),
        body: JSON.stringify({ partId, targetCustomerId, role }),
    })
    if (!response.ok) throw await moderationErrorFrom(response, 'Share part failed')
}

export async function unsharePart(token: string, partId: string, targetCustomerId: string): Promise<void> {
    const query = new URLSearchParams({ partId, targetCustomerId })
    const response = await fetchWithRetry(`${endpoints.partsShare}?${query}`, {
        method: HttpMethod.DELETE,
        changes: startChange(accessOf('part', partId, targetCustomerId)),
        headers: authHeaders(token),
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Unshare part failed')
}

/** Who a part is shared with. */
export async function getPartSharedUsers(token: string, partId: string): Promise<SearchUserResponse[]> {
    const response = await fetchWithRetry(`${endpoints.partsShared}?partId=${encodeURIComponent(partId)}`, { method: HttpMethod.GET, headers: authHeaders(token) })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Get part shared users failed')
    return (await response.json()) as SearchUserResponse[]
}
