import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { PartListResponse, PartScope } from '../models/part.models'
import { fetchWithRetry } from '../utils/apiUtils'
import { serverMessageErrorFrom } from '../utils/serverMessage'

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
