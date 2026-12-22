import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useAuth } from '../../context/AuthContext'
import { SearchDataType, searchContent } from '../../services/searchService'
import { Space } from '../../models/conversationHistory.models'

const SEARCH_DEBOUNCE_MS = 300

/** Semantic search over the customer's data, sent once typing pauses; conversations of `space` only. */
export function useContentSearch(query: string, types: SearchDataType[], space?: Space) {
    const { getAccessTokenSilently, isSignedOut } = useAuth()
    const trimmed = query.trim()
    const [debounced, setDebounced] = useState(trimmed)

    useEffect(() => {
        const timer = setTimeout(() => setDebounced(trimmed), SEARCH_DEBOUNCE_MS)
        return () => clearTimeout(timer)
    }, [trimmed])

    return useQuery({
        queryKey: ['content-search', types, debounced, space],
        queryFn: async () => searchContent(await getAccessTokenSilently(), debounced, types, space),
        enabled: debounced.length > 0 && !isSignedOut,
    })
}
