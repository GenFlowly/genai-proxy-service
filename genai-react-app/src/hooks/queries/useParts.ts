import { QueryClient, useQuery } from '@tanstack/react-query'
import { useAuth } from '../../context/AuthContext'
import { PartListResponse, PartResponse, PartScope } from '../../models/part.models'
import { getPart, getPartFollowers, getPartSharedUsers, listParts, searchParts } from '../../services/partService'
import { ServerMessageError } from '../../utils/serverMessage'
import { PART_FOLLOWERS_QUERY_KEY, PART_QUERY_KEY, PART_SEARCH_QUERY_KEY, PART_SHARES_QUERY_KEY, PARTS_QUERY_KEY } from './queryKeys'

/** How many parts one list asks for: the sidebar counts them, the picker shows them. */
export const PARTS_PAGE = 100

/**
 * One list of parts, kept for the session and fetched again when the /onboard
 * parts counter moves.
 */
export function usePartsList(scope: PartScope, enabled = true) {
    const { isAuthenticated, customerId, cacheVersions, getAccessTokenSilently } = useAuth()
    return useQuery({
        queryKey: [PARTS_QUERY_KEY, customerId, scope, cacheVersions?.parts ?? null],
        queryFn: async () => listParts(await getAccessTokenSilently(), scope, { limit: PARTS_PAGE }),
        enabled: enabled && isAuthenticated && !!customerId,
        staleTime: Infinity,
        retry: false,
    })
}

// The lists a part made or changed here joins on its own: Mine for its creator, the Library once it's public.
const joins = (part: PartResponse, scope: PartScope) =>
    (scope === 'mine' && part.role === 'OWNER') || (scope === 'library' && part.visibility === 'public')

/**
 * A part made or changed on this page, in every cached list at once. The
 * lists are read from an index that lags a write, so fetching them again now
 * could miss it; the /onboard parts counter refreshes them.
 */
export function showPartInLists(client: QueryClient, part: PartResponse): void {
    for (const [key, data] of client.getQueriesData<PartListResponse>({ queryKey: [PARTS_QUERY_KEY] })) {
        if (!data) continue
        const scope = key[2] as PartScope
        const listed = data.parts.some(item => item.id === part.id)
        const replaced = () => data.parts.map(item => (item.id === part.id ? part : item))
        let parts: PartResponse[]
        if (joins(part, scope)) parts = listed ? replaced() : [part, ...data.parts]
        else if (scope === 'mine' || scope === 'library') parts = listed ? data.parts.filter(item => item.id !== part.id) : data.parts
        else parts = listed ? replaced() : data.parts
        if (parts !== data.parts) client.setQueryData<PartListResponse>(key, { ...data, parts })
    }
}

/** A part deleted, or a new part's draft discarded: gone from every cached list. */
export function dropPartFromLists(client: QueryClient, partId: string): void {
    for (const [key, data] of client.getQueriesData<PartListResponse>({ queryKey: [PARTS_QUERY_KEY] })) {
        if (data?.parts.some(item => item.id === partId)) {
            client.setQueryData<PartListResponse>(key, { ...data, parts: data.parts.filter(item => item.id !== partId) })
        }
    }
}

/** The ids of every part a cached list holds. */
export function listedPartIds(client: QueryClient): ReadonlySet<string> {
    return new Set(client.getQueriesData<PartListResponse>({ queryKey: [PARTS_QUERY_KEY] })
        .flatMap(([, data]) => data?.parts.map(item => item.id) ?? []))
}

/** A part as a cached list holds it, for a change that knows only what changed. */
export function cachedPart(client: QueryClient, partId: string): PartResponse | undefined {
    for (const [, data] of client.getQueriesData<PartListResponse>({ queryKey: [PARTS_QUERY_KEY] })) {
        const found = data?.parts.find(item => item.id === partId)
        if (found) return found
    }
    return undefined
}

/** How many matches each group of the picker asks for. */
export const PART_SEARCH_LIMIT = 8

// An account without a vector store can't search; the lists already loaded are filtered instead.
const SEARCH_NOT_SET_UP = ['SEARCH_NOT_CONFIGURED', 'EMBEDDING_KEY_MISSING']

/**
 * The picker's search: Mine, Shared with me and the Library each searched on
 * their own, so a part lands in the group that decides how it's placed.
 * Null when the account's search isn't set up: the page filters the lists.
 */
export function usePartSearch(query: string, enabled = true) {
    const { isAuthenticated, customerId, cacheVersions, getAccessTokenSilently } = useAuth()
    const trimmed = query.trim()
    return useQuery({
        queryKey: [PART_SEARCH_QUERY_KEY, customerId, trimmed, cacheVersions?.parts ?? null],
        queryFn: async () => {
            const token = await getAccessTokenSilently()
            try {
                const [mine, shared, library] = await Promise.all(
                    (['mine', 'shared', 'library'] as const).map(scope => searchParts(token, trimmed, scope, PART_SEARCH_LIMIT)),
                )
                return { mine: mine.parts, shared: shared.parts, library: library.parts }
            } catch (error) {
                if (error instanceof ServerMessageError && error.status === 409 && SEARCH_NOT_SET_UP.includes(error.code ?? '')) return null
                throw error
            }
        },
        enabled: enabled && isAuthenticated && !!customerId && trimmed !== '',
        staleTime: Infinity,
        retry: false,
    })
}

/** A part's latest version, kept until the /onboard parts counter moves or a change here invalidates it. */
export function usePart(partId: string | null | undefined, enabled = true) {
    const { getAccessTokenSilently, isAuthenticated, cacheVersions } = useAuth()
    return useQuery({
        queryKey: [PART_QUERY_KEY, partId, cacheVersions?.parts ?? null],
        queryFn: async () => getPart(await getAccessTokenSilently(), partId!),
        enabled: enabled && isAuthenticated && !!partId,
        staleTime: Infinity,
        retry: false,
    })
}

/** The instructions that place a part, as the caller sees them. */
export function usePartFollowers(partId: string | null | undefined, enabled = true) {
    const { getAccessTokenSilently, isAuthenticated, cacheVersions } = useAuth()
    return useQuery({
        queryKey: [PART_FOLLOWERS_QUERY_KEY, partId, cacheVersions?.instructions ?? null, cacheVersions?.parts ?? null],
        queryFn: async () => getPartFollowers(await getAccessTokenSilently(), partId!),
        enabled: enabled && isAuthenticated && !!partId,
        retry: false,
    })
}

/** Who a part is shared with; only its creator and editors may ask. */
export function usePartShares(partId: string | null | undefined, enabled: boolean) {
    const { getAccessTokenSilently, isAuthenticated } = useAuth()
    return useQuery({
        queryKey: [PART_SHARES_QUERY_KEY, partId],
        queryFn: async () => getPartSharedUsers(await getAccessTokenSilently(), partId!),
        enabled: enabled && isAuthenticated && !!partId,
        retry: false,
    })
}
