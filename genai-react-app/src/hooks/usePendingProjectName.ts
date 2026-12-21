import { useAuth } from '../context/AuthContext'
import { useConversation } from '../context/ConversationContext'
import { loadHistoryCache } from '../components/widgets/ConversationHistoryWidget/historyCache'
import { useSpace } from './useSpace'

/**
 * The name of the project a new chat will be created in (the chat was started
 * from a project's plus), while that chat has no conversation yet. Read from
 * the history the sidebar keeps, so it costs no request; null when the
 * project isn't in it.
 */
export function usePendingProjectName(): string | null {
    const { conversationId, pendingProjectId } = useConversation()
    const { customerId } = useAuth()
    const space = useSpace()
    if (conversationId || !pendingProjectId) return null
    return loadHistoryCache(customerId, space)?.projects.find(p => p.projectId === pendingProjectId)?.name ?? null
}
