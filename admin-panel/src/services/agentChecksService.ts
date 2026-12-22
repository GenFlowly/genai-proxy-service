import type { AgentGraph } from '@genflowly/component-library'
import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import { AgentValidationResponse } from '../models/agentEditor.models'

/** The saved agent's check: its issues and, for each step, the values it can read. */
export function getAgentValidation(graphId: string): Promise<AgentValidationResponse> {
    return apiFetch<AgentValidationResponse>(endpoints.agentValidation(graphId))
}

/** The same check for the agent as edited, saved or not, so a new step lists what earlier steps write. Writes nothing. */
export function checkAgentDraft(graph: AgentGraph, category: string | undefined): Promise<AgentValidationResponse> {
    return apiFetch<AgentValidationResponse>(endpoints.agentCheck, {
        method: 'POST',
        body: {
            graph: {
                name: graph.name,
                category,
                maxIterations: graph.maxIterations,
                inputName: graph.inputName,
                entryPoint: graph.entryPoint,
                edges: graph.edges,
                nodes: graph.nodes.map(({ nodeId, nodeType, name, config }) => ({ nodeId, nodeType, name, config })),
            },
        },
    })
}
