import type {
    AgentGraph,
    ConditionOption,
    InstructionOption,
} from '@genflowly/component-library'
import { DefaultGraphResponse } from '../models/defaultGraph.models'
import { AgentSnapshot } from '../models/agentEditor.models'
import { InstructionResponse } from '../models/instructions.models'
import type { QueryClient } from '@tanstack/react-query'
import { AIVendor } from '../constants/vendors'
import { queries } from '../api/queries'

/**
 * Vendors offered as a node's model preference (system-key context: all).
 * Labels come from the caller's useVendorDisplayNames lookup so naming
 * stays sourced from the provider catalog.
 */
export const makeGraphVendors = (displayName: (vendorId: string) => string) =>
    Object.values(AIVendor).map((vendor) => ({
        id: vendor,
        label: displayName(vendor),
    }))

/**
 * Model-list loader for the editor's node model preference, through the
 * shared query cache so each vendor's list is fetched once. No system key
 * for the vendor (or a failed fetch) resolves to [] — the model field then
 * stays free-text.
 */
export function makeGetModelsForVendor(queryClient: QueryClient) {
    return (vendor: string): Promise<string[]> => queryClient.fetchQuery(queries.systemVendorModels(vendor))
}

export const CONDITION_OPTIONS: ConditionOption[] = [
    { key: 'needs_rewrite', type: 'bool', label: 'Needs rewrite' },
    { key: 'needs_more_context', type: 'bool', label: 'Needs more context' },
    { key: 'retrieval_results', type: 'list_empty', label: 'Retrieval results empty' },
    { key: 'error', type: 'bool', label: 'Error occurred' },
]

export function toInstructionOptions(instructions: InstructionResponse[]): InstructionOption[] {
    return instructions.map((instruction) => ({
        instructionId: instruction.id,
        name: instruction.name,
        latestVersion: instruction.version,
        preview: instruction.instruction.slice(0, 200),
    }))
}

/** Map a server graph response to the shape the visual editor consumes. */
export function toEditorGraph(graph: DefaultGraphResponse): AgentGraph {
    return {
        graphId: graph.graphId,
        name: graph.name,
        isDefault: graph.isDefault,
        entryPoint: graph.entryPoint,
        maxIterations: graph.maxIterations,
        inputName: graph.inputName ?? undefined,
        edges: graph.edges,
        layout: graph.layout ?? undefined,
        nodes: graph.nodes.map((node) => ({
            nodeId: node.nodeId,
            nodeType: node.nodeType,
            name: node.name,
            config: node.config,
        })),
    }
}

/**
 * An agent as its draft keeps it: the editor's graph and its category, in the field order the
 * server stores it, so a draft that comes back unchanged is not saved again.
 */
export function snapshotOf(graph: AgentGraph, category: string | undefined): AgentSnapshot {
    return {
        name: graph.name,
        category: category ?? null,
        maxIterations: graph.maxIterations,
        inputName: graph.inputName ?? null,
        entryPoint: graph.entryPoint,
        edges: graph.edges,
        nodes: graph.nodes.map((node) => ({ nodeId: node.nodeId, nodeType: node.nodeType, name: node.name, config: node.config })),
        layout: graph.layout ?? null,
    }
}

/** A saved draft as the editor opens it, on the agent it is a draft of. */
export function graphOfSnapshot(snapshot: AgentSnapshot, agent: Pick<AgentGraph, 'graphId' | 'isDefault'>): AgentGraph {
    return {
        graphId: agent.graphId,
        name: snapshot.name,
        isDefault: agent.isDefault,
        entryPoint: snapshot.entryPoint,
        maxIterations: snapshot.maxIterations,
        ...(snapshot.inputName ? { inputName: snapshot.inputName } : {}),
        edges: snapshot.edges,
        ...(snapshot.layout ? { layout: snapshot.layout } : {}),
        nodes: snapshot.nodes.map((node) => ({ ...node })),
    }
}

/**
 * The category picked for a saved agent: the draft's pick, else the published one. Code is never
 * a pick (a Coding agent step makes it), so it reads as Conversation.
 */
export function pickedCategoryOf(draftChoice: string | null, published: string | null | undefined): string {
    const picked = draftChoice ?? published
    return picked && picked !== 'CODE' ? picked : 'CONVERSATION'
}
