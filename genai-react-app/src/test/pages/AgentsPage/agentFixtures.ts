import type { Agent, AgentNode } from '../../../models/agents.models'

/** Agents shaped like the boards' tiles, for the agents list tests. */

const node = (nodeId: string, nodeType: string, name: string, config: object = {}): AgentNode => ({
    nodeId,
    nodeType,
    name,
    config: JSON.stringify(config),
})

const toolLoop = (from: string, tools: string, none = '__end__') => ({
    from,
    condition_key: 'tool_route',
    condition_type: 'tool_route',
    routes: { builtin: tools, caller: '__end__', none },
})

/** The System default: Memory → Agent with 8 tools in a loop → END. */
export const systemAgent = (over: Partial<Agent> = {}): Agent => ({
    graphId: 'GRPSYSTEM0001',
    name: 'Agent',
    isDefault: true,
    isSystem: true,
    entryPoint: 'mem',
    maxIterations: 40,
    edges: JSON.stringify({
        edges: [{ from: 'mem', to: 'agent' }, { from: 'tools', to: 'agent' }],
        conditional_edges: [toolLoop('agent', 'tools')],
    }),
    nodes: [
        node('mem', 'MEMORY', 'Memory'),
        node('agent', 'GENERATION', 'Agent', { instruction_id: 'i1', helperIds: ['HLP_A', 'HLP_B', 'HLP_C'] }),
        node('tools', 'TOOL_EXECUTOR', 'Tools', {
            tools: ['search_knowledge_base', 'web_search', 'generate_pdf', 'write_todos', 'fs_write', 'fs_read', 'fs_list', 'spawn_agent'],
        }),
    ],
    category: 'CONVERSATION',
    createdAt: '2026-10-08T12:00:00Z',
    updatedAt: '2026-10-08T12:00:00Z',
    usageCount: 1284,
    lastUsedAt: '2026-11-28T22:31:00Z',
    ...over,
})

/** The claim comparison template: two For each steps, a reviewer route and 9 steps. */
export const templateAgent = (over: Partial<Agent> = {}): Agent => ({
    graphId: 'GRPTEMPLATE01',
    name: 'Claim comparison',
    isDefault: false,
    isSystem: true,
    isTemplate: true,
    entryPoint: 'per_vendor',
    maxIterations: 12,
    edges: JSON.stringify({
        edges: [
            { from: 'per_vendor', to: 'extract' },
            { from: 'extract', to: 'align' },
            { from: 'align_tools', to: 'align' },
            { from: 'per_claim', to: 'report' },
            { from: 'report', to: 'reviewer' },
            { from: 'revise', to: '__end__' },
        ],
        conditional_edges: [
            toolLoop('align', 'align_tools', 'per_claim'),
            { from: 'reviewer', condition_key: 'verdict', condition_type: 'value', routes: { approved: '__end__', fixable: 'revise', unsafe: 'revise' } },
        ],
    }),
    nodes: [
        node('per_vendor', 'FOR_EACH', 'Each vendor answers', {
            items: [{ vendor: 'openai', model: 'gpt-5.4-nano' }, { vendor: 'xai', model: 'grok-4.3' }, { vendor: 'anthropic', model: 'x' }],
            steps: ['answer'],
            saves: 'answers',
        }),
        node('answer', 'QUERY_ANALYZER', 'Answer + claims', { output_key: 'answer' }),
        node('extract', 'QUERY_ANALYZER', 'Extract claims', { output_key: 'atomic_claims' }),
        node('align', 'QUERY_ANALYZER', 'Align', { output_key: 'matrix', tools: ['similarity'] }),
        node('align_tools', 'TOOL_EXECUTOR', 'Tools', { tools: ['similarity'] }),
        node('per_claim', 'FOR_EACH', 'Each disputed claim', { itemsFrom: 'disputed', steps: ['check'], saves: 'evidence' }),
        node('check', 'QUERY_ANALYZER', 'Check evidence', { output_key: 'verdict', tools: ['web_search'] }),
        node('report', 'RESPONSE_GENERATOR', 'Report', { output_key: 'generated_response' }),
        node('reviewer', 'QUERY_ANALYZER', 'Reviewer', { output_key: 'verdict', helper: 'reviewer' }),
        node('revise', 'RESPONSE_GENERATOR', 'Revise', { output_key: 'generated_response' }),
    ],
    category: 'CONVERSATION',
    createdAt: '2026-12-01T20:16:07Z',
    updatedAt: '2026-12-01T20:16:07Z',
    usageCount: 0,
    lastUsedAt: null,
    ...over,
})

/**
 * An own agent: Classify (an LLM step that searches, not the answer) → Plan →
 * Drafting, a Loop around Draft and Critique → Review (a Human check) → END,
 * with a branch-only step off Classify.
 */
export const ownAgent = (over: Partial<Agent> = {}): Agent => ({
    graphId: 'GRPOWN0000001',
    name: 'Deep research',
    isDefault: false,
    isSystem: false,
    entryPoint: 'classify',
    maxIterations: 60,
    edges: JSON.stringify({
        edges: [
            { from: 'plan', to: 'drafting' },
            { from: 'side', to: 'drafting' },
            { from: 'drafting', to: 'review' },
            { from: 'review', to: '__end__' },
            { from: 'classify_tools', to: 'classify' },
        ],
        conditional_edges: [
            toolLoop('classify', 'classify_tools', 'route'),
            { from: 'route', condition_key: 'kind', condition_type: 'value', routes: { deep: 'plan', __default__: 'side' } },
        ],
    }),
    nodes: [
        node('classify', 'QUERY_ANALYZER', 'Classify', { output_key: 'kind' }),
        node('classify_tools', 'TOOL_EXECUTOR', 'Tools', { tools: ['web_search', 'generate_pdf', 'write_todos', 'fs_read', 'fs_write', 'fs_list'] }),
        node('route', 'QUERY_ANALYZER', 'Route', { output_key: 'route' }),
        node('plan', 'QUERY_ANALYZER', 'Plan', { output_key: 'plan' }),
        node('side', 'QUERY_ANALYZER', 'Quick answer', { output_key: 'quick' }),
        node('drafting', 'LOOP', 'Drafting', { steps: ['draft', 'critique'], maxPasses: 3 }),
        node('draft', 'GENERATION', 'Draft', { instruction_id: 'i2', tools: ['web_search'] }),
        node('critique', 'QUERY_ANALYZER', 'Critique', { output_key: 'critique' }),
        node('review', 'HUMAN_INPUT', 'Review', {}),
    ],
    category: 'CONVERSATION',
    createdAt: '2026-11-20T10:00:00Z',
    updatedAt: '2026-11-27T10:00:00Z',
    usageCount: 12,
    lastUsedAt: '2026-11-27T18:00:00Z',
    ...over,
})

/** A chain of [steps] LLM steps, the last one answering, for the fixed-height checks. */
export const chainAgent = (steps: number): Agent => {
    const ids = Array.from({ length: steps }, (_, i) => `s${i + 1}`)
    return {
        graphId: `GRPCHAIN${steps}`,
        name: `${steps}-step pipeline`,
        isDefault: false,
        isSystem: false,
        entryPoint: ids[0],
        maxIterations: 100,
        edges: JSON.stringify({
            edges: ids.map((id, i) => ({ from: id, to: ids[i + 1] ?? '__end__' })),
        }),
        nodes: ids.map((id, i) =>
            node(id, i === steps - 1 ? 'RESPONSE_GENERATOR' : 'QUERY_ANALYZER', `Step ${i + 1}`, {
                output_key: i === steps - 1 ? 'generated_response' : `out${i + 1}`,
                ...(i % 33 === 1 ? { tools: ['web_search'] } : {}),
            })
        ),
        category: 'CONVERSATION',
        usageCount: 0,
    }
}
