import type { AgentGraph, SpecCheck, SpecFormat, SpecRender } from '@genflowly/component-library'
import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import { AgentResponse } from '../models/requestAgents.models'

/** The editor's agent, saved or not, as spec text, with the node each step id stands for. */
export function renderAgentSpec(graph: AgentGraph, category: string | undefined, format: SpecFormat): Promise<SpecRender> {
    return apiFetch<SpecRender>(endpoints.agentSpec, {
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
            format,
        },
    })
}

/** Checks spec text; with the editor's step ids a valid spec comes back as its graph. Writes nothing. */
export function checkAgentSpec(spec: string, format: SpecFormat, stepIds: Record<string, string>): Promise<SpecCheck> {
    return apiFetch<SpecCheck>(endpoints.agentSpecValidate, { method: 'POST', body: { spec, format, stepIds } })
}

/** The saved agent's spec as the export endpoint writes it. */
export async function exportAgentSpec(graphId: string, format: SpecFormat): Promise<string> {
    const body = await apiFetch<unknown>(endpoints.agentSpecExport(graphId, format))
    return typeof body === 'string' ? body : JSON.stringify(body, null, 2)
}

/** Imports spec text as a new agent of this admin account. */
export async function importAgentSpec(spec: string, format: SpecFormat | undefined): Promise<AgentResponse> {
    const { agent } = await apiFetch<{ agent: AgentResponse }>(endpoints.agentSpecImport, { method: 'POST', body: { spec, format } })
    return agent
}

/** Saves [text] as "<agent-name>.agent.yaml" (or .json). */
export function downloadSpec(text: string, agentName: string, format: SpecFormat): void {
    const slug = agentName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'agent'
    const blob = new Blob([text], { type: format === 'json' ? 'application/json' : 'application/yaml' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${slug}.agent.${format}`
    document.body.appendChild(link)
    link.click()
    link.remove()
    // After the click has handed the file to the browser
    setTimeout(() => URL.revokeObjectURL(url), 0)
}
