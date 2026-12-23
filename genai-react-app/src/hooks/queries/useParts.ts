import { useQuery } from '@tanstack/react-query'
import { useAuth } from '../../context/AuthContext'
import { PartScope } from '../../models/part.models'
import { listParts, searchParts } from '../../services/partService'
import { ServerMessageError } from '../../utils/serverMessage'
import { PART_SEARCH_QUERY_KEY, PARTS_QUERY_KEY } from './queryKeys'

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
