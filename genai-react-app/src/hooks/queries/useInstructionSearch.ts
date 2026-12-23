import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useAuth } from '../../context/AuthContext'
import { searchInstructions } from '../../services/instructionService'
import { INSTRUCTION_SEARCH_QUERY_KEY } from './queryKeys'

const SEARCH_DEBOUNCE_MS = 250

/** Shorter queries filter the list on the device instead. */
export const SERVER_SEARCH_MIN_CHARS = 2

/** The server's search over the instructions the caller can see, sent once typing pauses. */
export function useInstructionSearch(query: string, enabled = true) {
    const { getAccessTokenSilently, isSignedOut } = useAuth()
    const trimmed = query.trim()
    const [debounced, setDebounced] = useState(trimmed)

    useEffect(() => {
        const timer = setTimeout(() => setDebounced(trimmed), SEARCH_DEBOUNCE_MS)
        return () => clearTimeout(timer)
    }, [trimmed])

    return useQuery({
        queryKey: [INSTRUCTION_SEARCH_QUERY_KEY, debounced],
        queryFn: async () => searchInstructions(await getAccessTokenSilently(), debounced),
        enabled: enabled && debounced.length >= SERVER_SEARCH_MIN_CHARS && !isSignedOut,
        retry: false,
    })
}
