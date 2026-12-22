import type { TFunction } from 'i18next'
import type { Agent, AgentNode } from '../../../models/agents.models'

/**
 * What an agent tile draws: the agent's steps in plain words, from its entry
 * point along its main line. Tools aren't steps: a step that calls tools
 * carries the loop mark instead. A long path keeps its first step, the step
 * that writes the answer and its last step, and folds the rest (inner and
 * branch-only steps too) into "+N steps". The iOS app's AgentPath draws the
 * same path, so both show the same text for the same agent.
 */

export type AgentPathKind = 'llm' | 'memory' | 'human' | 'tools' | 'forEach' | 'loop' | 'parallel' | 'route' | 'folded' | 'other'

export interface AgentPathChip {
    id: string
    kind: AgentPathKind
    title: string
    /** The short line under the title ("LLM Loop", "Answers", "For each", "Loop · ≤ 3"). */
    line: string
    callsTools: boolean
    /** Tools the step may call; null when its tools come per request and aren't listed. */
    toolCount: number | null
    /** The folded chip: how many steps it stands for, and how many of them call tools. */
    hiddenCount: number
    hiddenToolSteps: number
}

export interface AgentToolChip {
    id: string
    label: string
    /** The tools the chip stands for ("fs_read, fs_write" for Files). */
    names: string[]
}

export interface AgentPath {
    chips: AgentPathChip[]
    /** Every step, flow steps and the steps inside them included; Tools steps aren't steps. */
    stepCount: number
    callsTools: boolean
    maxRounds: number
    /** Every tool any step may call, in the order the agent lists them. */
    toolNames: string[]
    /** One chip per tool, the file tools as one "Files ×n" chip. */
    toolChips: AgentToolChip[]
    toolStepCount: number
    helperCount: number
}

/** More than this many steps on the main line folds the path. */
export const UNFOLDED_LIMIT = 3

const END = '__end__'
const LLM_TYPES = new Set(['GENERATION', 'QUERY_ANALYZER', 'QUERY_REWRITER', 'RESULT_RANKER', 'RESPONSE_GENERATOR'])
const FLOW_TYPES = new Set(['FOR_EACH', 'LOOP', 'PARALLEL'])

type Config = Record<string, unknown>

interface GraphEdges {
    edges: { from: string; to: string }[]
    conditional: { from: string; condition_type?: string; routes: Record<string, string> }[]
}

function parseJson(text: string | undefined): Config {
    try {
        const value = JSON.parse(text || '{}')
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    } catch {
        return {}
    }
}

function parseEdges(text: string): GraphEdges {
    const raw = parseJson(text)
    return {
        edges: Array.isArray(raw.edges) ? (raw.edges as GraphEdges['edges']) : [],
        conditional: Array.isArray(raw.conditional_edges)
            ? (raw.conditional_edges as GraphEdges['conditional']).map(c => ({ ...c, routes: c.routes ?? {} }))
            : [],
    }
}

const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []

/**
 * Where a routing step's main line goes. A route that ends the run ends it
 * there (a reviewer's "approved"), so the other routes are side paths;
 * otherwise its first route, "true" before "false" and the default route last.
 */
export function mainRoute(routes: Record<string, string>): string | null {
    if (Object.values(routes).includes(END)) return null
    const rank = (label: string) => (label === 'true' ? 0 : label === '__default__' ? 2 : 1)
    const labels = Object.keys(routes).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
    return labels.length > 0 ? routes[labels[0]] : null
}

/** A For each step named by its items: "3 vendors", "Each claim". */
export function forEachTitle(name: string, config: Config, t: TFunction): string {
    let noun = ''
    const prefix = 'for each '
    const items = Array.isArray(config.items) ? config.items : null
    if (name.toLowerCase().startsWith(prefix)) {
        noun = name.slice(prefix.length).trim()
    } else if (typeof config.itemsFrom === 'string') {
        noun = config.itemsFrom.endsWith('s') ? config.itemsFrom.slice(0, -1) : config.itemsFrom
    } else if (items && items[0] && typeof items[0] === 'object') {
        // Items with a vendor are vendors, whatever else they carry (a model).
        const keys = Object.keys(items[0] as Config).sort()
        noun = keys.includes('vendor') ? 'vendor' : keys[0] ?? ''
    }
    if (!noun) noun = t('agentsPage.agentTile.item')
    if (items) {
        const plural = items.length === 1 || noun.endsWith('s') ? noun : `${noun}s`
        return `${items.length} ${plural}`
    }
    return t('agentsPage.agentTile.eachItem', { item: noun })
}

export function toolLabel(name: string, t: TFunction): string {
    switch (name) {
        case 'search_knowledge_base': return t('agentsPage.agentTile.toolKnowledge')
        case 'search_memories': return t('agentsPage.agentTile.toolMemories')
        case 'web_search': return t('agentsPage.agentTile.toolWebSearch')
        case 'generate_pdf': return t('agentsPage.agentTile.toolPdf')
        case 'write_todos': return t('agentsPage.agentTile.toolTodos')
        case 'spawn_agent': return t('agentsPage.agentTile.toolHelpers')
        case 'similarity': return t('agentsPage.agentTile.toolSimilarity')
        case 'ask_user': return t('agentsPage.agentTile.toolAskUser')
        case 'read_conversation_turn': return t('agentsPage.agentTile.toolReadTurn')
        default: {
            const words = name.replace(/_/g, ' ')
            return words.charAt(0).toUpperCase() + words.slice(1)
        }
    }
}

/** One chip per tool, the file tools grouped as "Files ×n", in the agent's order. */
export function toolChips(names: string[], t: TFunction): AgentToolChip[] {
    const files = names.filter(n => n.startsWith('fs_'))
    const chips: AgentToolChip[] = []
    for (const name of names) {
        if (name.startsWith('fs_')) {
            if (name !== files[0]) continue
            chips.push({
                id: 'fs',
                label: t('agentsPage.agentTile.toolFilesCount', { count: files.length }),
                names: files,
            })
        } else {
            chips.push({ id: name, label: toolLabel(name, t), names: [name] })
        }
    }
    return chips
}

function chipFor(
    node: AgentNode,
    config: Config,
    t: TFunction,
    isAnswer: boolean,
    callsTools: boolean,
    toolCount: number | null,
): AgentPathChip {
    let kind: AgentPathKind
    let title = node.name
    let line: string
    if (LLM_TYPES.has(node.nodeType)) {
        kind = 'llm'
        line = t(isAnswer ? 'agentsPage.agentTile.answers' : 'agentsPage.agentTile.llmStep')
    } else {
        switch (node.nodeType) {
            case 'MEMORY':
                kind = 'memory'
                line = t('agentsPage.agentTile.memory')
                break
            case 'HUMAN_INPUT':
                kind = 'human'
                line = t('agentsPage.agentTile.humanCheck')
                break
            case 'TOOL_EXECUTOR':
                kind = 'tools'
                line = t('agentsPage.agentTile.tools')
                break
            case 'FOR_EACH':
                kind = 'forEach'
                title = forEachTitle(node.name, config, t)
                line = t('agentsPage.agentTile.forEach')
                break
            case 'LOOP':
                kind = 'loop'
                line = t('agentsPage.agentTile.loop', {
                    cap: typeof config.maxPasses === 'number' ? config.maxPasses : 1,
                })
                break
            case 'PARALLEL':
                kind = 'parallel'
                line = t('agentsPage.agentTile.parallel')
                break
            case 'ROUTE':
                kind = 'route'
                line = t('agentsPage.agentTile.route')
                break
            default:
                kind = 'other'
                line = t('agentsPage.agentTile.step')
        }
    }
    return { id: node.nodeId, kind, title, line, callsTools, toolCount, hiddenCount: 0, hiddenToolSteps: 0 }
}

export function agentPath(agent: Agent, t: TFunction): AgentPath {
    const nodes = new Map<string, AgentNode>()
    for (const node of agent.nodes) if (!nodes.has(node.nodeId)) nodes.set(node.nodeId, node)
    const configs = new Map<string, Config>()
    nodes.forEach((node, id) => configs.set(id, parseJson(node.config)))
    const graph = parseEdges(agent.edges)
    const toolRouteOf = new Map<string, GraphEdges['conditional'][number]>()
    for (const route of graph.conditional) {
        if (route.condition_type === 'tool_route' && !toolRouteOf.has(route.from)) toolRouteOf.set(route.from, route)
    }
    const isTools = (id: string) => nodes.get(id)?.nodeType === 'TOOL_EXECUTOR'

    const innerOf = (id: string): string[] => {
        const node = nodes.get(id)
        if (!node || !FLOW_TYPES.has(node.nodeType)) return []
        const config = configs.get(id) ?? {}
        const branches = (Array.isArray(config.branches) ? config.branches : []).flatMap(b => strings(b))
        return [...branches, ...strings(config.steps)]
    }
    const innerIds = new Set(Array.from(nodes.keys()).flatMap(innerOf))

    // The tools a step lists itself, else those of the Tools step its tool loop runs.
    const toolsOf = (id: string): string[] | null => {
        const own = configs.get(id)?.tools
        if (Array.isArray(own)) return strings(own)
        const tools = toolRouteOf.get(id)?.routes.builtin
        if (tools && isTools(tools)) {
            const listed = configs.get(tools)?.tools
            return Array.isArray(listed) ? strings(listed) : null
        }
        return null
    }
    const stepCallsTools = (id: string): boolean => {
        const node = nodes.get(id)
        if (!node || !LLM_TYPES.has(node.nodeType)) return false
        return toolRouteOf.has(id) || (toolsOf(id) ?? []).length > 0
    }
    const callsTools = (id: string) => stepCallsTools(id) || innerOf(id).some(stepCallsTools)

    // The main line: plain edges, a tool loop's way out, and a routing step's first route.
    const mainLine: string[] = []
    const visited = new Set<string>()
    let cursor: string | null = agent.entryPoint
    while (cursor && cursor !== END && nodes.has(cursor) && !visited.has(cursor)) {
        const id: string = cursor
        visited.add(id)
        if (!isTools(id) && !innerIds.has(id)) mainLine.push(id)
        const plain = graph.edges.find(e => e.from === id)
        if (plain) {
            cursor = plain.to
        } else {
            const route = graph.conditional.find(c => c.from === id)
            cursor = route
                ? route.condition_type === 'tool_route'
                    ? route.routes.none ?? null
                    : mainRoute(route.routes)
                : null
        }
    }

    const writesAnswerItself = (id: string): boolean => {
        const node = nodes.get(id)
        if (!node) return false
        if (node.nodeType === 'RESPONSE_GENERATOR') return true
        if (node.nodeType !== 'GENERATION') return false
        const key = configs.get(id)?.output_key
        return typeof key !== 'string' || key === '' || key === 'generated_response'
    }
    // A flow step writes the answer when a step inside it does.
    const writesAnswer = (id: string) => writesAnswerItself(id) || innerOf(id).some(writesAnswerItself)
    const answerId = [...mainLine].reverse().find(writesAnswer) ?? null

    const steps = agent.nodes.filter(n => !isTools(n.nodeId)).map(n => n.nodeId)
    let shownIds = mainLine
    if (mainLine.length > UNFOLDED_LIMIT) {
        const keep = new Set([mainLine[0], answerId, mainLine[mainLine.length - 1]].filter(Boolean))
        shownIds = mainLine.filter(id => keep.has(id))
    }
    const covered = new Set([...shownIds, ...shownIds.flatMap(innerOf)])
    const hidden = steps.filter(id => !covered.has(id))

    const chips: AgentPathChip[] = shownIds.map(id => {
        const node = nodes.get(id)!
        return chipFor(
            node,
            configs.get(id) ?? {},
            t,
            id === answerId && LLM_TYPES.has(node.nodeType),
            callsTools(id),
            LLM_TYPES.has(node.nodeType) ? (toolsOf(id)?.length ?? null) : null,
        )
    })
    if (hidden.length > 0) {
        chips.splice(Math.min(1, chips.length), 0, {
            id: 'folded',
            kind: 'folded',
            title: t('agentsPage.agentTile.moreSteps', { count: hidden.length }),
            line: '',
            callsTools: false,
            toolCount: null,
            hiddenCount: hidden.length,
            hiddenToolSteps: hidden.filter(stepCallsTools).length,
        })
    }

    const toolNames: string[] = []
    for (const node of agent.nodes) {
        if (isTools(node.nodeId)) continue
        for (const name of toolsOf(node.nodeId) ?? []) if (!toolNames.includes(name)) toolNames.push(name)
    }

    // Helpers from the account library, legacy inline helpers, and steps run as a helper.
    const helpers = new Set<string>()
    configs.forEach(config => {
        strings(config.helperIds).forEach(id => helpers.add(id))
        if (Array.isArray(config.subagents)) {
            config.subagents.forEach((s, i) => {
                const name = s && typeof s === 'object' ? (s as Config).name : null
                helpers.add(`subagent:${typeof name === 'string' ? name : i}`)
            })
        }
        if (typeof config.helper === 'string' && config.helper) helpers.add(config.helper)
    })

    return {
        chips,
        stepCount: steps.length,
        callsTools: steps.some(stepCallsTools),
        maxRounds: agent.maxIterations,
        toolNames,
        toolChips: toolChips(toolNames, t),
        toolStepCount: steps.filter(stepCallsTools).length,
        helperCount: helpers.size,
    }
}
