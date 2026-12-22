import { REQUEST_TYPE_LABELS, REQUEST_TYPE_VARIABLES, RequestType } from '../constants/requestTypes'
import { DefaultGraphResponse } from '../models/defaultGraph.models'
import { AgentResponse, CreateGraphAgentRequest, GenerationNodeConfig, RequestAgentMapStatus } from '../models/requestAgents.models'

/** The agent categories the proxy stores, in the order the pickers offer them. */
export const AGENT_CATEGORIES = ['CONVERSATION', 'CODE', 'MEMORY', 'TITLE_CREATOR', 'INSTRUCTIONS'] as const

export type AgentCategory = (typeof AGENT_CATEGORIES)[number]

const CATEGORY_LABELS: Record<string, string> = {
    CONVERSATION: 'Conversation',
    CODE: 'Code',
    MEMORY: 'Memory',
    TITLE_CREATOR: 'Title creator',
    INSTRUCTIONS: 'Instructions',
}

/** The step that runs Claude Code, Codex or OpenCode on the person's Mac. */
const CODING_AGENT_NODE_TYPE = 'CODING_AGENT'

/** The parts of an agent its category depends on. */
type CategorySource = { category?: string | null; nodes?: { nodeType: string }[] | null }

/** "Title creator" for TITLE_CREATOR; an unknown category reads as itself. */
export function categoryLabel(category: string | null | undefined): string {
    const key = category ?? 'CONVERSATION'
    return CATEGORY_LABELS[key] ?? key
}

/** Whether the agent has a Coding agent step, which makes it a Code agent. */
export function hasCodingAgentStep(agent: Pick<CategorySource, 'nodes'>): boolean {
    return !!agent.nodes?.some((node) => node.nodeType === CODING_AGENT_NODE_TYPE)
}

/**
 * The agent's category: CODE for an agent with a Coding agent step, whatever its row says (the
 * server sets it from the steps); else the stored one, or CONVERSATION when there is none.
 */
export function agentCategory(agent: CategorySource): string {
    if (hasCodingAgentStep(agent)) return 'CODE'
    return agent.category ?? 'CONVERSATION'
}

/**
 * What a category picker offers [agent] (null: a new agent, which has no steps yet). Only the
 * steps make an agent Code, so a coding agent gets Code alone and every other agent the rest.
 */
export function categoryOptions(agent: Pick<CategorySource, 'nodes'> | null): { value: AgentCategory; label: string }[] {
    const coding = agent !== null && hasCodingAgentStep(agent)
    return AGENT_CATEGORIES
        .filter((category) => (category === 'CODE') === coding)
        .map((category) => ({ value: category, label: categoryLabel(category) }))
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
 * Every agent the panel manages: the account's list, with the conversation default first. The
 * default graph is listed by its own endpoint, so it joins the list when the agents endpoint
 * leaves it out. Here "default" means the System's conversation default only: an agent this
 * admin account made its own default is an ordinary agent on this page.
 */
export function withDefaultGraph(agents: AgentResponse[], defaultGraph: DefaultGraphResponse | null | undefined): AgentResponse[] {
    const rest = agents
        .filter((agent) => agent.graphId !== defaultGraph?.graphId)
        .map((agent) => (agent.isDefault ? { ...agent, isDefault: false } : agent))
    if (!defaultGraph) return rest
    const listed = agents.find((agent) => agent.graphId === defaultGraph.graphId)
    return [listed ? { ...listed, isDefault: true } : defaultGraphAgent(defaultGraph), ...rest]
}

/**
 * A new agent with [agent]'s steps, routes and layout, for POST /agents/graph. The steps keep
 * their ids as tempIds, which the server swaps for new ids everywhere the graph names them.
 */
export function copyOf(agent: AgentResponse): CreateGraphAgentRequest {
    return {
        name: `${agent.name} copy`,
        maxIterations: agent.maxIterations,
        entryPoint: agent.entryPoint,
        edges: agent.edges,
        layout: agent.layout ?? null,
        inputName: agent.inputName ?? null,
        isDefault: false,
        category: agentCategory(agent),
        nodes: agent.nodes.map(({ nodeId, nodeType, name, config }) => ({ tempId: nodeId, nodeType, name, config })),
    }
}

/** Where an agent's editor lives ('default': the conversation default's), its history at `/history` under it. */
export function editorPathOf(kind: 'default' | 'agent', graphId: string): string {
    return kind === 'default' ? '/default-agents/default-graph' : `/default-agents/agent/${encodeURIComponent(graphId)}`
}

/** Who made an agent, as the tiles say it. */
export const createdByOf = (agent: AgentResponse) => (agent.isSystem ? 'System' : 'Admin account')
