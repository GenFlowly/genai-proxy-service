import type { AgentGraph, SpecCheck, SpecFormat, SpecIssue, SpecRender } from '@genflowly/component-library'
import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { fetchWithRetry } from '../utils/apiUtils'
import { Agent } from '../models/agents.models'
import { applyAgentToCaches } from './agentsService'
import { getCustomerInstructions } from './instructionService'
import { upsertInstruction } from '../stores/instructionsStore'
import { serverMessageText, translatedIssue, serverMessageErrorFrom } from '../utils/serverMessage'

const headers = (token: string) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
})

function failure(response: Response, what: string): Promise<Error> {
    return serverMessageErrorFrom(response, `${what} failed`)
}

/** The editor's agent, saved or not, as spec text, with the node each step id stands for. */
export async function renderAgentSpec(
    token: string,
    graph: AgentGraph,
    category: string | undefined,
    format: SpecFormat,
): Promise<SpecRender> {
    const response = await fetchWithRetry(endpoints.agentSpec, {
        background: true,
        method: HttpMethod.POST,
        safeToRepeat: 'check',
        headers: headers(token),
        body: JSON.stringify({
            graph: {
                name: graph.name,
                category,
                maxIterations: graph.maxIterations,
                inputName: graph.inputName,
                entryPoint: graph.entryPoint,
                edges: graph.edges,
                nodes: graph.nodes.map(n => ({ nodeId: n.nodeId, nodeType: n.nodeType, name: n.name, config: n.config })),
            },
            format,
        }),
    })
    if (!response.ok) throw await failure(response, 'Showing the spec')
    return (await response.json()) as SpecRender
}

/** Checks spec text; with the editor's step ids, a valid spec comes back as its graph. Writes nothing. */
export async function checkAgentSpec(
    token: string,
    spec: string,
    format: SpecFormat,
    stepIds?: Record<string, string>,
): Promise<SpecCheck> {
    const response = await fetchWithRetry(endpoints.agentSpecValidate, {
        background: true,
        method: HttpMethod.POST,
        safeToRepeat: 'check',
        headers: headers(token),
        body: JSON.stringify({ spec, format, stepIds }),
        retries: 0,
    })
    if (!response.ok) throw await failure(response, 'Checking the spec')
    const check = (await response.json()) as SpecCheck
    return { ...check, issues: check.issues.map(translatedIssue) }
}

/** The saved agent's spec exactly as the export endpoint returns it. */
export async function exportAgentSpec(token: string, graphId: string, format: SpecFormat): Promise<string> {
    const response = await fetchWithRetry(endpoints.agentSpecExport(graphId, format), {
        method: HttpMethod.GET,
        headers: { Authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw await failure(response, 'Exporting the agent')
    return response.text()
}

/** Imports spec text as a new agent; a spec with issues comes back with all of them and writes nothing. */
export async function importAgentSpec(
    token: string,
    spec: string,
    format: SpecFormat | undefined,
): Promise<{ agent: Agent } | { issues: SpecIssue[] }> {
    const response = await fetchWithRetry(endpoints.agentSpecImport, {
        method: HttpMethod.POST,
        headers: headers(token),
        body: JSON.stringify({ spec, format }),
        retries: 0,
    })
    if (response.status === 400) {
        const body = await response.json().catch(() => null)
        return { issues: body?.issues?.map(translatedIssue) ?? [{ message: serverMessageText(body, 'The spec isn’t valid.') }] }
    }
    if (!response.ok) throw await failure(response, 'Importing the agent')
    const body = (await response.json()) as { agent: Agent; instructionsCreated?: string[] }
    // Like create, update and fork: the agent picker and Settings see it without a reload.
    applyAgentToCaches(body.agent)
    if (body.instructionsCreated?.length) await learnInstructions(token, body.instructionsCreated)
    return { agent: body.agent }
}

/** The instructions an import created, into the local list, as createInstruction's write-through does. */
async function learnInstructions(token: string, names: string[]): Promise<void> {
    try {
        const { instructions } = await getCustomerInstructions(token)
        ;(instructions ?? []).filter(i => names.includes(i.name)).forEach(upsertInstruction)
    } catch (err) {
        console.error('Failed to load the instructions an import created', err)
    }
}

/** Saves text as a file named after the agent: "<name>.agent.yaml" or ".json". */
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
    URL.revokeObjectURL(url)
}
