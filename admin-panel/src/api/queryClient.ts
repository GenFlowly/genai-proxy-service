import { QueryCache, QueryClient } from '@tanstack/react-query'

/**
 * The panel's query client. A failed read reports through [onError] (the error toast), once per
 * failure. Data stays fresh for 30 s, so moving between pages reuses it; after that a revisit
 * revalidates, which the ETag makes a 304 when nothing changed. No retries: a failure is shown
 * at once, with the request id to look up.
 */
export function createQueryClient(onError: (error: unknown) => void): QueryClient {
    return new QueryClient({
        queryCache: new QueryCache({ onError }),
        defaultOptions: {
            queries: {
                retry: false,
                refetchOnWindowFocus: false,
                staleTime: 30_000,
            },
        },
    })
}
