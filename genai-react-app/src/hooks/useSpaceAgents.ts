import { Agent, AgentCategory, agentCategory, effectiveDefaultAgentId } from '../models/agents.models'
import { Space } from '../models/conversationHistory.models'
import { useCustomerAgents } from './queries/useCustomerAgents'
import { useSpace } from './useSpace'

/** The agents a page's chats run: Code agents on Build, Conversation agents on Chat. */
const SPACE_AGENT_CATEGORY: Record<Space, AgentCategory> = { chat: 'CONVERSATION', build: 'CODE' }

export function spaceAgents(agents: Agent[], space: Space): Agent[] {
    return agents.filter(agent => agentCategory(agent) === SPACE_AGENT_CATEGORY[space])
}

/**
 * The agent a space's chats run, out of that space's agents: the pick while it
 * is still one of them, else their default. Without a pick or a default, Chat
 * follows the server's default agent (null), while Build runs its first Code
 * agent: the server refuses a build chat without one.
 */
export function effectiveSpaceAgentId(agents: Agent[], space: Space, pick: string | null): string | null {
    const id = effectiveDefaultAgentId(agents, pick)
    return space === 'build' ? id ?? agents[0]?.graphId ?? null : id
}

/** On Build, whether the account has no Code agent to run a chat with; known once the agents are in. */
export function useCodeAgentNeeded(): boolean {
    const space = useSpace()
    const { data } = useCustomerAgents()
    return space === 'build' && !!data && spaceAgents(data.agents ?? [], 'build').length === 0
}
