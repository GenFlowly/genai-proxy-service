export interface AgentNode {
    nodeId: string
    nodeType: string
    name: string
    config: string
    /** Display name of the instruction referenced by the node config (if any) */
    instructionName?: string | null
}

/**
 * Coarse grouping of agents by what they power. The server always resolves a
 * category (stored attribute → request-type mapping → CONVERSATION), but the
 * field stays optional here for responses cached by older clients.
 */
export type AgentCategory = 'CONVERSATION' | 'CODE' | 'MEMORY' | 'TITLE_CREATOR' | 'INSTRUCTIONS'

export const AGENT_CATEGORIES: AgentCategory[] = ['CONVERSATION', 'CODE', 'MEMORY', 'TITLE_CREATOR', 'INSTRUCTIONS']

/**
 * The category to filter/act on. An agent with a Coding agent step is always CODE, whatever an
 * older response says; otherwise the stored category, or CONVERSATION when a response predates
 * categories.
 */
export function agentCategory(agent: Agent): AgentCategory {
    if (hasCodingAgentStep(agent)) return 'CODE'
    return agent.category ?? 'CONVERSATION'
}

/** Whether the agent has a Coding agent step, which makes it a Code agent. */
export function hasCodingAgentStep(agent: Pick<Agent, 'nodes'>): boolean {
    return !!agent.nodes?.some(n => n.nodeType === CODING_AGENT_NODE_TYPE)
}

export interface Agent {
    graphId: string
    name: string
    isDefault: boolean
    entryPoint: string
    maxIterations: number
    edges: string
    nodes: AgentNode[]
    /** Serialized canvas layout for the visual graph editor */
    layout?: string
    /** The agent's name for the person's message; absent reads "Prompt". */
    inputName?: string | null
    /**
     * True for admin-published System-owned agents, shared read-only across
     * customers. Editing one requires forking it first (POST .../fork).
     */
    isSystem?: boolean
    /**
     * Non-null when the graph backs an internal request flow (e.g.
     * CONVERSATION_TITLE, NOTE_TITLE, INSTRUCTION_PERSONA, MEMORY_EXTRACTION).
     * Conversation agent pickers exclude these.
     */
    requestType?: string | null
    category?: AgentCategory
    createdAt?: string
    updatedAt?: string
    /** The published version: what chats run. */
    version?: number
    /** Chat turns that ran this agent; test runs from the editor don't count. */
    usageCount?: number
    /** When a chat turn last ran this agent (UTC ISO-8601). */
    lastUsedAt?: string | null
    /** A System agent to start from: Use template makes an editable copy. */
    isTemplate?: boolean
}

export interface GetCustomerAgentsResponse {
    agents: Agent[]
}

/**
 * The single agent the react app treats as the default: the user's explicit
 * pick (dropdown selection) when it still exists, else their own default
 * graph, else the System-published default. Exactly one agent is ever the
 * default; the Agents page badge and the picker both use this.
 */
export function effectiveDefaultAgentId(agents: Agent[], selectedAgentId: string | null): string | null {
    if (selectedAgentId && agents.some(a => a.graphId === selectedAgentId)) return selectedAgentId
    const fallback =
        agents.find(a => !a.isSystem && a.isDefault) ??
        agents.find(a => a.isSystem && a.isDefault)
    return fallback?.graphId ?? null
}

/** The step that runs a coding CLI on the person's Mac (the Mac app's Coding agent step). */
export const CODING_AGENT_NODE_TYPE = 'CODING_AGENT'

/**
 * Whether the conversation's agent (the pick, else the default) has a Coding agent step. Such an
 * agent runs on one model only: each model would run the coding work again in the same folder.
 */
export function isCodingAgentSelected(agents: Agent[], selectedAgentId: string | null): boolean {
    const id = effectiveDefaultAgentId(agents, selectedAgentId)
    const agent = agents.find(a => a.graphId === id)
    return !!agent && hasCodingAgentStep(agent)
}

// ── Create request types ──────────────────────────────────────────────────────

export interface NewAgentNode {
    tempId: string
    nodeType: string
    name: string
    config: string
}

export interface CreateGraphAgentRequest {
    name: string
    maxIterations: number
    entryPoint: string
    edges: string
    layout?: string
    inputName?: string
    isDefault?: boolean
    /** Omitted → the server defaults to CONVERSATION. */
    category?: AgentCategory
    nodes: NewAgentNode[]
}

/** The backend returns the created graph as a single Agent */
export type CreateGraphAgentResponse = Agent

// ── Edit request types ────────────────────────────────────────────────────────

export interface UpdateAgentNodePatch {
    nodeId: string
    name?: string
    config?: string
}

export interface UpdateAgentRequest {
    name?: string
    isDefault?: boolean
    maxIterations?: number
    entryPoint?: string
    edges?: string
    layout?: string
    /** The agent's name for the person's message; omitted keeps it, '' clears it. */
    inputName?: string
    /** Omitted → the stored category is kept. */
    category?: AgentCategory
    nodes?: UpdateAgentNodePatch[]
    addNodes?: NewAgentNode[]
    removeNodeIds?: string[]
}

/**
 * The backend returns the same shape as a single Agent on a successful PUT,
 * always under the same graphId. System agents reject edits with 403 — the
 * editable copy comes from the explicit fork endpoint instead.
 */
export type UpdateAgentResponse = Agent

/** POST /agents/{graphId}/fork returns the customer-owned fork. */
export type ForkAgentResponse = Agent

/** A value a step can read, as the agent check names it. */
export interface ReadableKey {
    key: string
    label: string
    /** The step that writes it; null for the run's own values. */
    sourceStepId?: string | null
    /** That step's type, or "BUILTIN" for the run's own values. */
    sourceType: string
    fields?: string[]
}

/** GET /agents/{graphId}/validation: the saved agent's issues and, per step, what it can read. */
export interface AgentValidationResponse {
    valid: boolean
    issues: { stepId?: string | null; field?: string | null; message: string }[]
    readableKeys: Record<string, ReadableKey[]>
}
