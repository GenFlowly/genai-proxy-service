import { useLocation } from 'react-router'
import { Space } from '../models/conversationHistory.models'

/** The space a path's page shows: Build under /build, Chat everywhere else. */
export function spaceOf(pathname: string): Space {
    return pathname === '/build' || pathname.startsWith('/build/') ? 'build' : 'chat'
}

/** The space of the page on screen. */
export function useSpace(): Space {
    return spaceOf(useLocation().pathname)
}

/** The space's page, or one of its conversations: /chat, /chat/:id, /build, /build/:id. */
export function spacePath(space: Space, conversationId?: string | null): string {
    return conversationId ? `/${space}/${encodeURIComponent(conversationId)}` : `/${space}`
}
