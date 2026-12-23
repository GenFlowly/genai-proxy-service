import { useSyncExternalStore } from 'react'
import { Space } from '../models/conversationHistory.models'
import { spacePath } from './useSpace'

/**
 * The conversation last open in each space, per tab (sessionStorage), so Chat's and Build's links
 * go back to it instead of starting a new chat. The Mac app's Open Chat and Open Build read these keys
 * inside the page, so their names and values (/chat/<id>, /build/<id>) are shared with it.
 */
const SPACES: readonly Space[] = ['chat', 'build']

export const lastConversationPathKey = (space: Space): string => `unbiase:lastConversationPath:${space}`

const CONVERSATION_PATH: Record<Space, RegExp> = { chat: /^\/chat\/[^/?#]+$/, build: /^\/build\/[^/?#]+$/ }

const listeners = new Set<() => void>()

function stored(space: Space): string | null {
    try {
        return sessionStorage.getItem(lastConversationPathKey(space))
    } catch {
        return null
    }
}

function write(space: Space, path: string | null): void {
    if (stored(space) === path) return
    try {
        if (path) sessionStorage.setItem(lastConversationPathKey(space), path)
        else sessionStorage.removeItem(lastConversationPathKey(space))
    } catch {
        // Storage off: the links open the bare page, a new chat
    }
    listeners.forEach(listener => listener())
}

/** The path of the conversation last open in the space in this tab, or null. */
export function lastConversationPath(space: Space): string | null {
    const path = stored(space)
    return path && CONVERSATION_PATH[space].test(path) ? path : null
}

/** The conversation on screen in the space, loaded. */
export function rememberConversationPath(space: Space, conversationId: string): void {
    write(space, spacePath(space, conversationId))
}

/** The space starts a new chat, or what it showed wasn't one of its own conversations. */
export function forgetConversationPath(space: Space): void {
    write(space, null)
}

/** The conversation is gone (deleted): no link may lead back to it. */
export function forgetConversation(conversationId: string): void {
    SPACES.forEach(space => {
        if (stored(space) === spacePath(space, conversationId)) write(space, null)
    })
}

/** Signing out: the next account in this tab starts from new chats. */
export function forgetAllConversationPaths(): void {
    SPACES.forEach(forgetConversationPath)
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

/** Each space's remembered conversation path, re-rendering when one changes. */
export function useLastConversationPaths(): Record<Space, string | null> {
    const chat = useSyncExternalStore(subscribe, () => lastConversationPath('chat'))
    const build = useSyncExternalStore(subscribe, () => lastConversationPath('build'))
    return { chat, build }
}
