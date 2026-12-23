import type { Agent } from '../models/agents.models'
import type { AgentHome } from '../pages/AgentsPage/components/AgentTile'
import { HostIdentity, isHostIdentity } from './macBridge'

/** The id prefix of the Code agents that ship with the Mac app. */
export const BUNDLED_AGENT_PREFIX = 'bundled:'

/** The id form the Mac app mints for an agent made on it; the server's ids are GRP followed by hex. */
const LOCAL_AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const isBundledAgent = (agent: Pick<Agent, 'graphId' | 'isSystem'>): boolean =>
    !!agent.isSystem && agent.graphId.startsWith(BUNDLED_AGENT_PREFIX)

/**
 * Where an agent lives, for the pill on its tile: shipped with the app, or made on this Mac.
 * Under a host identity every agent of your own is on this Mac before any sign-in; afterwards
 * the ones the Mac minted are. On the website nothing is said.
 */
export function agentHome(agent: Pick<Agent, 'graphId' | 'isSystem'>, identity: HostIdentity | null | undefined): AgentHome | null {
    if (isBundledAgent(agent)) return 'builtIn'
    if (agent.isSystem || !isHostIdentity(identity)) return null
    return identity.mode === 'local' || LOCAL_AGENT_ID.test(agent.graphId) ? 'thisMac' : null
}
