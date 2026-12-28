import { useEffect, useState } from 'react'
import { useLocation } from 'react-router'
import { useConversation } from '../../../../context/ConversationContext'
import { findTurn, useOlderTurns } from '../../../../context/OlderTurnsContext'
import { spacePath, useSpace } from '../../../../hooks/useSpace'
import { revealMessageIdOf } from './citedConversation'

/** The library starts its landing on the latest reply 100 ms after the turns are drawn, and would undo an earlier jump. */
const LANDING_START_MS = 150

/**
 * The cited reply the library shows in place of the latest one, when the navigation asks for one.
 * In a chat that came in parts it is given only a reply loaded at that moment: it shows a reply as
 * soon as its turn appears, so one that comes in later, while the person scrolls, would pull them
 * away. A reply that isn't loaded is sought instead, once for each navigation.
 */
export function useCitedReply(): string | null {
    const { conversationId, conversationBlockList } = useConversation()
    const { isPaged, older, opening, seekTurn } = useOlderTurns()
    const { key, state, pathname } = useLocation()
    const space = useSpace()
    const cited = revealMessageIdOf(state)

    const isAsked = isPaged && !!cited && pathname === spacePath(space, conversationId)
    const isLoaded = isAsked && !!findTurn(conversationBlockList, older?.turns ?? 0, { messageId: cited })
    const [answer, setAnswer] = useState<{ key: string; opening: number; wasLoaded: boolean } | null>(null)
    const isAnswered = answer?.key === key
    useEffect(() => {
        if (isAsked && !isAnswered) setAnswer({ key, opening, wasLoaded: isLoaded })
    }, [isAsked, isAnswered, key, opening, isLoaded])

    const sought = isAsked && isAnswered && !answer.wasLoaded ? cited : null
    useEffect(() => {
        if (!sought) return undefined
        const timer = setTimeout(() => seekTurn({ messageId: sought }), LANDING_START_MS)
        return () => clearTimeout(timer)
    }, [sought, key, seekTurn])

    if (!isPaged) return cited
    // Only at the opening it was asked in: a chat opened again draws the turn anew
    const isShown = isAnswered ? answer.wasLoaded && answer.opening === opening : isLoaded
    return isAsked && isShown ? cited : null
}
