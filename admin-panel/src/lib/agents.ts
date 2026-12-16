import { REQUEST_TYPE_LABELS, REQUEST_TYPE_VARIABLES, RequestType } from '../constants/requestTypes'
import { DefaultGraphResponse } from '../models/defaultGraph.models'
import { AgentResponse, GenerationNodeConfig, RequestAgentMapStatus } from '../models/requestAgents.models'

/** The agent categories the proxy stores, in the order the pickers offer them. */
export const AGENT_CATEGORIES = ['CONVERSATION', 'MEMORY', 'TITLE_CREATOR', 'INSTRUCTIONS'] as const

const CATEGORY_LABELS: Record<string, string> = {
    CONVERSATION: 'Conversation',
    MEMORY: 'Memory',
    TITLE_CREATOR: 'Title creator',
    INSTRUCTIONS: 'Instructions',
}

/** "Title creator" for TITLE_CREATOR; an unknown category reads as itself. */
export function categoryLabel(category: string | null | undefined): string {
    const key = category ?? 'CONVERSATION'
    return CATEGORY_LABELS[key] ?? key
}

/** The action's name from the server's registry, else the panel's own, else its request type. */
export function actionLabel(entry: RequestAgentMapStatus): string {
    return entry.displayName ?? REQUEST_TYPE_LABELS[entry.requestType as RequestType] ?? entry.requestType
}

/** An action runs only while a stored, enabled mapping resolves to an agent. */
export function isActionMapped(entry: RequestAgentMapStatus): boolean {
    return entry.effectiveSource === 'DDB'
}

/** The template variables the server fills for the action's prompts. */
export function actionVariables(entry: RequestAgentMapStatus): string[] {
    return entry.templateVariables ?? REQUEST_TYPE_VARIABLES[entry.requestType as RequestType] ?? []
}

/** The entry node of a one-step GENERATION agent, or null for any other shape (the default graph). */
export function generationNode(agent: AgentResponse) {
    const node = agent.nodes.find((n) => n.nodeId === agent.entryPoint)
    return node?.nodeType === 'GENERATION' ? node : null
}

/** A GENERATION node's config, or null when it is not valid JSON. */
export function parseConfig(config: string): GenerationNodeConfig | null {
    try {
        return JSON.parse(config) as GenerationNodeConfig
    } catch {
        return null
    }
}

/** The agents an action can run: the request-agent map runs one GENERATION step. */
export function mappableAgents(agents: AgentResponse[]): AgentResponse[] {
    return agents.filter((agent) => generationNode(agent) !== null)
}

/** The default graph as an agent of the list, shaped like the others. */
export function defaultGraphAgent(graph: DefaultGraphResponse): AgentResponse {
    return {
        graphId: graph.graphId,
        name: graph.name,
        isDefault: true,
        isSystem: true,
        entryPoint: graph.entryPoint,
        maxIterations: graph.maxIterations,
        edges: graph.edges,
        layout: graph.layout ?? null,
        nodes: graph.nodes.map(({ nodeId, nodeType, name, config }) => ({ nodeId, nodeType, name, config })),
        category: 'CONVERSATION',
        createdAt: graph.createdAt,
        updatedAt: graph.updatedAt,
    }
}

/**
 * Every agent the panel manages: the account's list, with the conversation default first.
 * The default graph is listed by its own endpoint, so it joins the list when the agents
 * endpoint leaves it out.
 */
export function withDefaultGraph(agents: AgentResponse[], defaultGraph: DefaultGraphResponse | null | undefined): AgentResponse[] {
    if (!defaultGraph) return agents
    const listed = agents.find((agent) => agent.graphId === defaultGraph.graphId)
    const rest = agents.filter((agent) => agent.graphId !== defaultGraph.graphId)
    return [listed ? { ...listed, isDefault: true } : defaultGraphAgent(defaultGraph), ...rest]
}
