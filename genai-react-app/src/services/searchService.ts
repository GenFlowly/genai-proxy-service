import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { fetchWithRetry } from '../utils/apiUtils'
import { serverMessageErrorFrom } from '../utils/serverMessage'
import { Space } from '../models/conversationHistory.models'

export type SearchDataType = 'conversation' | 'memory'

export interface SearchResultItem {
    type: string
    key: string
    title?: string | null
    snippet: string
    // Similarity for a vector-DB hit; absent for a keyword match.
    score?: number | null
    matchedChunks: number
    createdAt?: string | null
    // 'keyword': a record not yet in the vector DB that contains every query word.
    match?: 'semantic' | 'keyword'
}

export interface SearchResponse {
    results: SearchResultItem[]
    // The code of a message about how the search ran (SEARCH_KEYWORD_ONLY).
    notice?: string | null
}

/** `space` keeps the conversation hits to that page's; memories aren't in a space. */
export async function searchContent(
    token: string,
    query: string,
    types: SearchDataType[],
    space?: Space
): Promise<SearchResponse> {
    const url = `${endpoints.search}?q=${encodeURIComponent(query)}&types=${types.join(',')}${space ? `&space=${space}` : ''}`
    const response = await fetchWithRetry(url, {
        method: HttpMethod.GET,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Search failed')
    }

    return (await response.json()) as SearchResponse
}
