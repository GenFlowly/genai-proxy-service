import { useMemo } from 'react'
import { AIConfig, useAI } from '../context/AIContext'
import { useAuth } from '../context/AuthContext'
import { Agent, CODING_AGENT_NODE_TYPE, hasCodingAgentStep } from '../models/agents.models'
import { Space } from '../models/conversationHistory.models'
import { AIVendorAPIKeyStatus, APIKeyStatus } from '../models/storeCustomerVendorAPIKeys.models'
import { HostIdentity, lacksAccount } from '../utils/macBridge'
import { useCustomerAgents } from './queries/useCustomerAgents'
import { useSpace } from './useSpace'
import { effectiveSpaceAgentId, spaceAgents } from './useSpaceAgents'

/** The coding CLI a Coding agent step runs when its config names none (the step editor's default). */
export const DEFAULT_CODING_CLI = 'claude-code'

/** The CLI a Code agent's first Coding agent step runs, and the model that step names, if any. */
export interface CodingCli {
    cli: string
    model: string | null
}

/** A Code agent on the page, running on the host without the account: its CLI, and the vendor+model its turns send. */
export interface LocalCodeAgent extends CodingCli {
    agent: Agent
    aiConfig: AIConfig
}

/** The CLI and model of the agent's first Coding agent step; null for an agent without one. */
export function codingCliOf(agent: Pick<Agent, 'nodes'>): CodingCli | null {
    const step = agent.nodes?.find(n => n.nodeType === CODING_AGENT_NODE_TYPE)
    if (!step) return null
    let config: Record<string, unknown> = {}
    try {
        const parsed: unknown = JSON.parse(step.config || '{}')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as Record<string, unknown>
    } catch {
        config = {}
    }
    const cli = typeof config.agent === 'string' && config.agent.trim() ? config.agent.trim() : DEFAULT_CODING_CLI
    const model = typeof config.model === 'string' && config.model.trim() ? config.model.trim() : null
    return { cli, model }
}

/**
 * The vendor and model a turn of a Code agent sends when the host has no account to ask the
 * server for (this Mac alone, or an account the server can't reach): the models card is empty
 * then, and the CLI on the host is the model. The step's CLI is the vendor; the model is the
 * step's own, else the CLI itself. Null on Chat, with an account, or for an agent that is no
 * Code agent: the turn then sends the models the person switched on, as on the website.
 */
export function localCodeAgentConfig(
    agent: Pick<Agent, 'nodes'> | null | undefined,
    identity: HostIdentity | null | undefined,
    space: Space,
): AIConfig | null {
    if (space !== 'build' || !lacksAccount(identity) || !agent || !hasCodingAgentStep(agent)) return null
    const coding = codingCliOf(agent)
    return coding ? { aiVendor: coding.cli, model: coding.model ?? coding.cli } : null
}

/**
 * The CLI as a vendor with a key, for the conversation widget: its composer sends when some
 * vendor has a valid key, and a Code agent run on the host by its CLI needs none.
 */
export function localCodeKeyStatus(cli: string): AIVendorAPIKeyStatus {
    return { aiVendor: cli, isAPIKeyValid: true, status: APIKeyStatus.VALID, updateSuccessful: true }
}

/**
 * The Code agent the Build page runs on the host without the account, out of the agents already
 * loaded for its picker: null on Chat, with an account, or while the page's agent is no Code agent.
 */
export function useLocalCodeAgent(): LocalCodeAgent | null {
    const space = useSpace()
    const { hostIdentity } = useAuth()
    const { selectedCodeAgentId } = useAI()
    const { data } = useCustomerAgents()
    return useMemo(() => {
        if (space !== 'build' || !lacksAccount(hostIdentity)) return null
        const agents = spaceAgents(data?.agents ?? [], 'build')
        const id = effectiveSpaceAgentId(agents, 'build', selectedCodeAgentId ?? null)
        const agent = agents.find(a => a.graphId === id)
        const aiConfig = localCodeAgentConfig(agent, hostIdentity, space)
        const coding = agent ? codingCliOf(agent) : null
        return agent && aiConfig && coding ? { agent, aiConfig, ...coding } : null
    }, [space, hostIdentity, data, selectedCodeAgentId])
}
