import { AgentResponse } from '../../models/requestAgents.models'

/**
 * What a tile draws for an agent: its steps in plain words along the main line from the entry
 * point, the tool loop marked on the steps that call tools. A port of the web app's agentPath,
 * kept to what the admin tiles show; a long line keeps its first step and its last two and
 * folds the rest into "+N".
 */

export type PathStepKind = 'llm' | 'memory' | 'human' | 'flow' | 'other'

export interface PathStep {
    id: string
    title: string
    kind: PathStepKind
    /** The step calls tools, looping until it answers without them. */
    loops: boolean
}

export interface AgentPath {
    steps: PathStep[]
    /** Steps of the main line folded out of [steps], shown as "+N" after the first. */
    folded: number
    /** Every step, tool steps aside. */
    stepCount: number
    /** Every tool any step may call, in the order the agent lists them. */
    toolNames: string[]
}

const END = '__end__'
/** More than this many steps on the main line folds the path. */
const UNFOLDED_LIMIT = 3
const LLM_TYPES = new Set(['GENERATION', 'QUERY_ANALYZER', 'QUERY_REWRITER', 'RESULT_RANKER', 'RESPONSE_GENERATOR'])
const FLOW_TYPES = new Set(['FOR_EACH', 'LOOP', 'PARALLEL', 'ROUTE'])
const CONTAINER_TYPES = new Set(['FOR_EACH', 'LOOP', 'PARALLEL'])

type Config = Record<string, unknown>

interface Edges {
    edges: { from: string; to: string }[]
    conditional: { from: string; condition_type?: string; routes: Record<string, string> }[]
}

function parseObject(text: string | null | undefined): Config {
    try {
        const value = JSON.parse(text || '{}')
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    } catch {
        return {}
    }
}

function parseEdges(text: string): Edges {
    const raw = parseObject(text)
    return {
        edges: Array.isArray(raw.edges) ? (raw.edges as Edges['edges']) : [],
        conditional: Array.isArray(raw.conditional_edges)
            ? (raw.conditional_edges as Edges['conditional']).map((c) => ({ ...c, routes: c.routes ?? {} }))
            : [],
    }
}

const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []

/** Where a routing step's main line goes: nowhere when a route ends the run, else its first route. */
function mainRoute(routes: Record<string, string>): string | null {
    if (Object.values(routes).includes(END)) return null
    const rank = (label: string) => (label === 'true' ? 0 : label === '__default__' ? 2 : 1)
    const labels = Object.keys(routes).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    return labels.length > 0 ? routes[labels[0]] : null
}

function kindOf(nodeType: string): PathStepKind {
    if (LLM_TYPES.has(nodeType)) return 'llm'
    if (nodeType === 'MEMORY') return 'memory'
    if (nodeType === 'HUMAN_INPUT') return 'human'
    if (FLOW_TYPES.has(nodeType)) return 'flow'
    return 'other'
}

export function agentPath(agent: Pick<AgentResponse, 'nodes' | 'edges' | 'entryPoint'>): AgentPath {
    const nodes = new Map(agent.nodes.map((node) => [node.nodeId, node]))
    const configs = new Map(agent.nodes.map((node) => [node.nodeId, parseObject(node.config)]))
    const graph = parseEdges(agent.edges)
    const isTools = (id: string) => nodes.get(id)?.nodeType === 'TOOL_EXECUTOR'
    const toolRouteOf = new Map(graph.conditional.filter((c) => c.condition_type === 'tool_route').map((c) => [c.from, c]))

    const innerIds = new Set(
        agent.nodes
            .filter((node) => CONTAINER_TYPES.has(node.nodeType))
            .flatMap((node) => {
                const config = configs.get(node.nodeId) ?? {}
                const branches = (Array.isArray(config.branches) ? config.branches : []).flatMap((b) => strings(b))
                return [...branches, ...strings(config.steps)]
            })
    )

    // The tools a step lists itself, else those of the Tools step its tool loop runs
    const toolsOf = (id: string): string[] => {
        const own = configs.get(id)?.tools
        if (Array.isArray(own)) return strings(own)
        const target = toolRouteOf.get(id)?.routes.builtin
        return target && isTools(target) ? strings(configs.get(target)?.tools) : []
    }
    const loops = (id: string) => LLM_TYPES.has(nodes.get(id)?.nodeType ?? '') && (toolRouteOf.has(id) || toolsOf(id).length > 0)

    const mainLine: string[] = []
    const visited = new Set<string>()
    let cursor: string | null = agent.entryPoint
    while (cursor && cursor !== END && nodes.has(cursor) && !visited.has(cursor)) {
        const id: string = cursor
        visited.add(id)
        if (!isTools(id) && !innerIds.has(id)) mainLine.push(id)
        const plain = graph.edges.find((edge) => edge.from === id)
        if (plain) {
            cursor = plain.to
        } else {
            const route = graph.conditional.find((c) => c.from === id)
            cursor = route ? (route.condition_type === 'tool_route' ? route.routes.none ?? null : mainRoute(route.routes)) : null
        }
    }

    const shown = mainLine.length > UNFOLDED_LIMIT ? [mainLine[0], ...mainLine.slice(-2)] : mainLine
    const toolNames: string[] = []
    for (const node of agent.nodes) {
        if (isTools(node.nodeId)) continue
        for (const name of toolsOf(node.nodeId)) if (!toolNames.includes(name)) toolNames.push(name)
    }

    return {
        steps: shown.map((id) => {
            const node = nodes.get(id)!
            return { id, title: node.name || node.nodeType, kind: kindOf(node.nodeType), loops: loops(id) }
        }),
        folded: mainLine.length - shown.length,
        stepCount: agent.nodes.filter((node) => !isTools(node.nodeId)).length,
        toolNames,
    }
}

/** The path in one line of text: "Memory › Agent ↻ › End". */
export function pathText(path: AgentPath): string {
    const titles = path.steps.map((step) => `${step.title}${step.loops ? ' ↻' : ''}`)
    if (path.folded > 0) titles.splice(1, 0, `+${path.folded}`)
    return [...titles, 'End'].join(' › ')
}

/** The steps as the Details card names them: "Memory, Agent with tools". */
export function stepsSummary(path: AgentPath): string {
    const names = path.steps.map((step) => (step.loops ? `${step.title} with tools` : step.title))
    if (path.folded > 0) names.splice(1, 0, `${path.folded} more`)
    return names.join(', ')
}
