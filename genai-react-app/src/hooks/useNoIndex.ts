import { useEffect } from 'react'

/**
 * Asks search engines not to index the page, or follow its links, while it is
 * shown: a conversation, which its owner may have shared publicly. The
 * X-Robots-Tag header (scripts/securityHeaders.js, the router worker) says the
 * same to crawlers that run no script.
 */
export function useNoIndex(): void {
    useEffect(() => {
        const meta = document.createElement('meta')
        meta.name = 'robots'
        meta.content = 'noindex, nofollow'
        document.head.appendChild(meta)
        return () => meta.remove()
    }, [])
}
