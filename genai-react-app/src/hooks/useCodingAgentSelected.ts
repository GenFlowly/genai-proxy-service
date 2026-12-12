import { useMemo } from 'react'
import { agentCategory, isCodingAgentSelected } from '../models/agents.models'
import { useCustomerAgents } from './queries/useCustomerAgents'

/** Whether the conversation's agent has a Coding agent step, so only one model may be on. */
export function useCodingAgentSelected(selectedAgentId: string | null): boolean {
    const { data } = useCustomerAgents()
    return useMemo(
        () => isCodingAgentSelected((data?.agents ?? []).filter(a => agentCategory(a) === 'CONVERSATION'), selectedAgentId),
        [data, selectedAgentId],
    )
}
