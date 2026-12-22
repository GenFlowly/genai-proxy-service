import { opensConversation, type WebSource } from '@genflowly/component-library'
import { spacePath } from '../../../../hooks/useSpace'
import type { Space } from '../../../../models/conversationHistory.models'

/** Router state asking the chat to show one reply when its conversation opens. */
export interface RevealReplyState {
    revealMessageId?: string
}

/** The reply a navigation asks the chat to show, if any. */
export function revealMessageIdOf(state: unknown): string | null {
    const id = (state as RevealReplyState | null)?.revealMessageId
    return typeof id === 'string' && id ? id : null
}

/**
 * Where a source citing a past conversation opens: that conversation on the
 * page's space, at the reply the source came from. Null for any other source.
 */
export function citedConversationRoute(
    source: WebSource,
    space: Space
): { path: string; state: RevealReplyState } | null {
    if (!opensConversation(source) || !source.ref) return null
    const { key, messageId } = source.ref
    return { path: spacePath(space, key), state: messageId ? { revealMessageId: messageId } : {} }
}
