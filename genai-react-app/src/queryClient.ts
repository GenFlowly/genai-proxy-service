import { QueryCache, QueryClient } from '@tanstack/react-query'
import { CONVERSATION_LIST_CHANGED_EVENT } from './constants/events'
import { recordHostRefusal, saysOutcome } from './stores/hostRefusalStore'
import { ServerMessageError } from './utils/serverMessage'

/** A query's failure that is a host's refusal goes to the refusal notice, whichever fetch made it; what became of a change, fetchWithRetry has told. */
export function noteHostRefusal(error: unknown): void {
    if (error instanceof ServerMessageError && error.code && !saysOutcome(error.code)) recordHostRefusal({ code: error.code, params: error.params ?? null })
}

/**
 * Singleton so non-React code (AuthContext.logout) can clear it. Defaults
 * preserve the app's pre-react-query behavior: no refetch-on-focus (the only
 * focus hook is AuthContext's visibilitychange session check) and no
 * query-level retries — fetchWithRetry already retries transient failures,
 * stacking retries on top would multiply them. The clear on an account switch
 * silences a query, not a mutation: its refusal is fetchWithRetry's alone, which
 * knows whose call it was.
 */
export const queryClient = new QueryClient({
    queryCache: new QueryCache({ onError: noteHostRefusal }),
    defaultOptions: {
        queries: {
            retry: false,
            refetchOnWindowFocus: false,
            staleTime: 0,
        },
    },
})

/** Asks again for what the page shows and couldn't get, once the reason is over: no query repeats itself. */
export function repeatFailedQueries(): void {
    void queryClient.refetchQueries({ type: 'active', predicate: ({ state }) => state.status === 'error' })
}

/** Asks again for everything the page shows: a change may have been done that no answer told of. */
export function refreshShown(): void {
    void queryClient.invalidateQueries()
    window.dispatchEvent(new CustomEvent(CONVERSATION_LIST_CHANGED_EVENT))
}
