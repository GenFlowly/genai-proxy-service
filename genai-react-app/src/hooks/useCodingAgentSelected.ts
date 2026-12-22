import { useMemo } from 'react'
import { useAI } from '../context/AIContext'
import { hasCodingAgentStep } from '../models/agents.models'
import { useCustomerAgents } from './queries/useCustomerAgents'
import { useSpace } from './useSpace'
import { effectiveSpaceAgentId, spaceAgents } from './useSpaceAgents'

/** Whether the page's agent (its space's pick) has a Coding agent step, so only one model may be on. */
export function useCodingAgentSelected(): boolean {
    const space = useSpace()
    const { selectedAgentId, selectedCodeAgentId } = useAI()
    const { data } = useCustomerAgents()
    return useMemo(() => {
        const agents = spaceAgents(data?.agents ?? [], space)
        const id = effectiveSpaceAgentId(agents, space, space === 'build' ? selectedCodeAgentId : selectedAgentId)
        const agent = agents.find(a => a.graphId === id)
        return !!agent && hasCodingAgentStep(agent)
    }, [data, space, selectedAgentId, selectedCodeAgentId])
}
