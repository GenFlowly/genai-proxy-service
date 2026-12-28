import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react'
import { ConversationTurn, OlderTurns, OutlineTurn } from '../models/conversation.models'
import { hasSessionEnded } from '../utils/sessionToken'

/** A turn someone asked to see: by one of its messages (the prompt or a reply), or by its number in the chat. */
export type SoughtTurn = { messageId: string } | { number: number }

export interface OlderTurnsContextValue {
    /** What lies before the loaded turns; null when nothing does. */
    older: OlderTurns | null
    /** The chat on screen came in parts, also once its last part is loaded. */
    isPaged: boolean
    /** Grows each time a chat is opened, the same one again included. */
    opening: number
    isLoading: boolean
    /** The page before couldn't be loaded, after the quiet retries. */
    hasFailed: boolean
    /** What the server said when it can't give the page before at all, so asking again won't help; null otherwise. */
    refusal: string | null
    /** The session ended, so only a sign-in brings the page before: the next call to load it leads there. */
    needsSignIn: boolean
    /**
     * Loads the page before the loaded turns. One at a time: a call while one loads does nothing.
     * A page that is there waits for `whenAtRest` before it comes on screen.
     */
    loadOlderTurns: (whenAtRest?: () => Promise<void>) => Promise<void>
    /** The turn to load back to and show; null when none is asked for. */
    soughtTurn: SoughtTurn | null
    seekTurn: (turn: SoughtTurn | null) => void
    /** Every turn of the chat as one line, oldest first; null until it is asked for and loaded. */
    outline: OutlineTurn[] | null
    /** Loads the outline of a chat with turns that aren't loaded. */
    loadOutline: () => Promise<void>
}

/** A chat that came whole: every chat of a server that doesn't know pages. */
const WHOLE_CHAT: OlderTurnsContextValue = {
    older: null,
    isPaged: false,
    opening: 0,
    isLoading: false,
    hasFailed: false,
    refusal: null,
    needsSignIn: false,
    loadOlderTurns: async () => undefined,
    soughtTurn: null,
    seekTurn: () => undefined,
    outline: null,
    loadOutline: async () => undefined,
}

export const OlderTurnsContext = createContext<OlderTurnsContextValue>(WHOLE_CHAT)

/** The turns of the chat on screen that aren't loaded, and the way to them. */
export const useOlderTurns = (): OlderTurnsContextValue => useContext(OlderTurnsContext)

/** The message id of a turn's prompt; a turn sent from this page has it on its replies only. */
export function promptIdOf(turn: ConversationTurn): string | undefined {
    return turn.promptMessageId ?? turn.responseMessages.find(m => m.previousMessageId)?.previousMessageId
}

/** The loaded turn someone asked for; `turnsBefore` turns aren't loaded. */
export function findTurn(turns: ConversationTurn[], turnsBefore: number, sought: SoughtTurn): ConversationTurn | undefined {
    if ('number' in sought) return turns[sought.number - 1 - turnsBefore]
    return turns.find(turn => promptIdOf(turn) === sought.messageId
        || turn.responseMessages.some(m => m.messageId === sought.messageId))
}

/** The loaded turns with a page's turns before them. A turn both hold stays as it is on screen. */
export function withOlderTurns(loaded: ConversationTurn[], page: ConversationTurn[]): ConversationTurn[] {
    const known = new Set(loaded.map(promptIdOf).filter(Boolean))
    const missing = page.filter(turn => !known.has(promptIdOf(turn)))
    return missing.length > 0 ? [...missing, ...loaded] : loaded
}

/** What the loading needs from the owner of the chat. */
interface ChatOwner {
    fetchPage: (conversationId: string, cursor: string) => Promise<{ blocks: ConversationTurn[]; older: OlderTurns | null }>
    prepend: (turns: ConversationTurn[]) => void
    /** Null from a server that has no outline. */
    fetchOutline: (conversationId: string) => Promise<OutlineTurn[] | null>
    /** Opens the chat again from its newest page; does nothing when that would disturb a reply being written. */
    openAnew: (conversationId: string) => Promise<void>
    accessRefused: () => void
    signIn: () => void
}

interface OpenChat {
    conversationId: string
    older: OlderTurns | null
    isLoading?: boolean
    /** A page was asked for after the session had ended. */
    needsSignIn?: boolean
    /** The server refused its cursor, so only opening the chat again leads further back. */
    isCursorRefused?: boolean
    /** Its outline is loaded, or on its way. */
    hasOutline?: boolean
}

/**
 * Loads the turns before the loaded ones, page by page. Each page brings what lies before it,
 * which replaces what was known, so nothing is counted twice. `startOpening` is called with every
 * chat that comes on screen: a page asked for by an earlier opening is dropped when it arrives.
 */
export function useOlderTurnsLoader(owner: ChatOwner): {
    startOpening: (conversationId: string, older: OlderTurns | null) => void
    value: OlderTurnsContextValue
} {
    const ownerRef = useRef(owner)
    ownerRef.current = owner

    const [older, setOlder] = useState<OlderTurns | null>(null)
    const [isPaged, setPaged] = useState(false)
    const [opening, setOpening] = useState(0)
    const [isLoading, setLoading] = useState(false)
    const [failure, setFailure] = useState<{ refusal?: string; needsSignIn?: boolean } | null>(null)
    const [soughtTurn, setSoughtTurn] = useState<SoughtTurn | null>(null)
    const [outline, setOutline] = useState<OutlineTurn[] | null>(null)

    // A new object for each opening: the one a page was asked for is still on screen when it is this one
    const chatRef = useRef<OpenChat>({ conversationId: '', older: null })
    // A chat opened anew because its cursor was refused; a second refusal ends in Try again, not in a loop
    const reopenedRef = useRef<string | null>(null)

    // The turns that aren't loaded don't change any more, so one answer lasts as long as the chat is open
    const loadOutline = useCallback(async () => {
        const chat = chatRef.current
        if (!chat.older || chat.hasOutline) return
        chat.hasOutline = true
        try {
            const turns = await ownerRef.current.fetchOutline(chat.conversationId)
            if (chatRef.current === chat) setOutline(turns)
        } catch (error) {
            console.warn('Loading the outline failed', error)
            chat.hasOutline = false
        }
    }, [])

    const startOpening = useCallback((conversationId: string, olderTurns: OlderTurns | null) => {
        const before = chatRef.current
        // The page can load a chat twice as it starts: what was asked for in it stays asked for
        if (before.conversationId !== conversationId) setSoughtTurn(null)
        chatRef.current = { conversationId, older: olderTurns }
        if (reopenedRef.current !== conversationId) reopenedRef.current = null
        setOlder(olderTurns)
        setPaged(olderTurns !== null)
        setOpening(count => count + 1)
        setLoading(false)
        setFailure(null)
        setOutline(null)
        // The Outline may be open over the chat, and asks for its turns only as it opens
        if (before.conversationId === conversationId && before.hasOutline) loadOutline()
    }, [loadOutline])

    const loadOlderTurns = useCallback(async (whenAtRest?: () => Promise<void>) => {
        const chat = chatRef.current
        if (!chat.older || chat.isLoading) return
        if (chat.needsSignIn) {
            setFailure({ needsSignIn: true })
            ownerRef.current.signIn()
            return
        }
        const isOnScreen = () => chatRef.current === chat
        const openAnew = () => {
            reopenedRef.current = chat.conversationId
            return ownerRef.current.openAnew(chat.conversationId)
        }
        chat.isLoading = true
        setLoading(true)
        setFailure(null)
        try {
            if (chat.isCursorRefused) {
                await openAnew()
                if (isOnScreen()) setFailure({})
                return
            }
            const page = await ownerRef.current.fetchPage(chat.conversationId, chat.older.cursor)
            // A page that leads no further back would be asked for again and again
            if (page.older && page.older.turns >= chat.older.turns) throw new Error('The page brought no older turns')
            await whenAtRest?.()
            if (!isOnScreen()) return
            ownerRef.current.prepend(page.blocks)
            chat.older = page.older
            setOlder(page.older)
            reopenedRef.current = null
        } catch (error) {
            if (!isOnScreen()) return
            const status = (error as { status?: number } | null)?.status
            console.warn('Loading older turns failed', error)
            // Not to the sign-in at once: that leaves the page, and the prompt being written with it
            chat.needsSignIn = hasSessionEnded(error)
            if (status === 403) ownerRef.current.accessRefused()
            chat.isCursorRefused = status === 400
            if (chat.isCursorRefused && reopenedRef.current !== chat.conversationId) {
                await openAnew()
                if (!isOnScreen()) return
            }
            setFailure({
                refusal: status === 403 || status === 413 ? (error as Error).message : undefined,
                needsSignIn: chat.needsSignIn,
            })
        } finally {
            chat.isLoading = false
            if (isOnScreen()) setLoading(false)
        }
    }, [])

    const seekTurn = useCallback((turn: SoughtTurn | null) => {
        setSoughtTurn(turn)
        if (turn) setFailure(null)
    }, [])

    const value = useMemo<OlderTurnsContextValue>(() => ({
        older, isPaged, opening, isLoading, hasFailed: failure !== null, refusal: failure?.refusal ?? null,
        needsSignIn: failure?.needsSignIn ?? false,
        loadOlderTurns, soughtTurn, seekTurn, outline, loadOutline,
    }), [older, isPaged, opening, isLoading, failure, loadOlderTurns, soughtTurn, seekTurn, outline, loadOutline])

    return { startOpening, value }
}
