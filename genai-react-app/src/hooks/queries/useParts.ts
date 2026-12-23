import { useQuery } from '@tanstack/react-query'
import { useAuth } from '../../context/AuthContext'
import { PartScope } from '../../models/part.models'
import { listParts } from '../../services/partService'
import { PARTS_QUERY_KEY } from './queryKeys'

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
