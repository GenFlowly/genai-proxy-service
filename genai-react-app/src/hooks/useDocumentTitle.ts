import { useEffect } from 'react'
import { APP_NAME } from '../constants/appName'

/** Longest a part of the title runs before it's cut with "…". */
const MAX_PART_CHARS = 60

type TitlePart = string | null | undefined

/**
 * The browser tab's title: what the page shows, most specific first, then the
 * app's name, e.g. "Claim comparison | Agents | Unbiase AI". Blank parts and
 * repeats are left out, and a long part (a memory's text) is cut short.
 */
export function pageTitle(parts: readonly TitlePart[]): string {
    const seen = new Set<string>()
    const kept: string[] = []
    for (const part of [...parts, APP_NAME]) {
        const text = part?.replace(/\s+/g, ' ').trim()
        if (!text || seen.has(text.toLowerCase())) continue
        seen.add(text.toLowerCase())
        kept.push(text.length > MAX_PART_CHARS ? `${text.slice(0, MAX_PART_CHARS - 1).trimEnd()}…` : text)
    }
    return kept.join(' | ')
}

/** Names the browser tab after what the page shows: see [pageTitle]. */
export function useDocumentTitle(parts: readonly TitlePart[]): void {
    const title = pageTitle(parts)
    useEffect(() => {
        document.title = title
    }, [title])
}
