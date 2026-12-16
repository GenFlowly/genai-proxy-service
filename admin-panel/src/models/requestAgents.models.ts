// Mirrors of the backend DTOs in genai-proxy-server models/api/
// RequestAgentMapModels.kt, CreateAgentRequest.kt and GetCustomerAgentsResponse.kt.

export interface RequestAgentMapEntry {
    scope: string
    requestType: string
    mapKey: string
    graphId: string
    enabled: boolean
    updatedBy?: string | null
    createdAt?: string | null
    updatedAt?: string | null
}

export interface RequestAgentMapStatus {
    requestType: string
    /** Human-readable action name from the backend RequestType registry. */
    displayName?: string
    /** Template variables the server supplies to this action's prompts. */
    templateVariables?: string[]
    /** Map key of the agent serving the action; null when unresolved (disabled/unmapped). */
    effectiveMapKey?: string | null
    effectiveSource: 'DDB' | 'UNRESOLVED'
    ddbEntry?: RequestAgentMapEntry | null
}

export interface GetRequestAgentMapResponse {
    entries: RequestAgentMapStatus[]
}

export interface PutRequestAgentMapRequest {
    /** Optional label for logs; the server derives it from the agent name when left out. */
    mapKey?: string
    graphId: string
    enabled: boolean
}

export interface ModelPreference {
    aiVendor: string
    model: string
}

export interface CreateAgentRequest {
    name: string
    instructionId: string
    instructionVersion?: number | null
    outputFormat: 'text' | 'json'
    modelPreference?: ModelPreference | null
    inputTemplate: string
    maxTokens?: number | null
    /** Reasoning effort pinned on the node (none|low|medium|high); omit for vendor default. */
    thinkingLevel?: string | null
    /** Agent category; the server defaults to CONVERSATION. */
    category?: string
}

export interface AgentNodeResponse {
    nodeId: string
    nodeType: string
    name: string
    config: string
}

export interface AgentResponse {
    graphId: string
    name: string
    isDefault: boolean
    entryPoint: string
    maxIterations: number
    edges: string
    nodes: AgentNodeResponse[]
    /** Editor canvas layout JSON; null when never saved from the editor. */
    layout?: string | null
    /** The agent's name for the person's message; null reads "Prompt". */
    inputName?: string | null
    /** Published by the System (every customer sees it); false for agents this admin account owns. */
    isSystem?: boolean
    /** A System agent imported from a bundled template, for accounts to start from. */
    isTemplate?: boolean
    /** Always resolved server-side; defaults to CONVERSATION on older rows. */
    category?: string
    createdAt?: string | null
    updatedAt?: string | null
    /** The published version: what chats run. */
    version?: number
}

export interface GetCustomerAgentsResponse {
    agents: AgentResponse[]
}

export interface UpdateAgentNodePatch {
    nodeId: string
    name?: string
    config?: string
}

/** Partial update for PUT /v1/agents/{graphId} — absent fields keep their values. */
export interface UpdateAgentRequest {
    name?: string
    nodes?: UpdateAgentNodePatch[]
}

/** A node of POST /v1/agents/graph; entryPoint, edges and layout name nodes by tempId. */
export interface NewAgentNode {
    tempId: string
    nodeType: string
    name: string
    config: string
}

/** POST /v1/agents/graph: a multi-step agent owned by the caller. */
export interface CreateGraphAgentRequest {
    name: string
    maxIterations: number
    entryPoint: string
    edges: string
    layout?: string | null
    inputName?: string | null
    isDefault: boolean
    category?: string
    nodes: NewAgentNode[]
}

/** Parsed shape of a GENERATION node's config JSON (snake_case on the wire). */
export interface GenerationNodeConfig {
    instruction_id: string
    instruction_version?: number | null
    input_template?: string
    output_format?: string
    model_preference?: { vendor: string; model: string } | null
    max_tokens?: number | null
    thinking_level?: string | null
}
