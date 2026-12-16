import { describe, expect, it } from 'vitest'
import { agentPath, pathText, stepsSummary } from '../components/agents/agentPath'
import { AgentResponse } from '../models/requestAgents.models'
import { DefaultGraphResponse } from '../models/defaultGraph.models'
import { copyOf, withDefaultGraph } from './agents'

const agent = (graphId: string, extra: Partial<AgentResponse> = {}): AgentResponse => ({
    graphId,
    name: graphId,
    isDefault: false,
    entryPoint: 'n1',
    maxIterations: 1,
    edges: '{}',
    nodes: [{ nodeId: 'n1', nodeType: 'GENERATION', name: 'Step', config: '{}' }],
    ...extra,
})

const defaultGraph = {
    graphId: 'GRPDEFAULT',
    name: 'Agent Loop v3',
    isDefault: true,
    isSystem: true,
    entryPoint: 'n1',
    maxIterations: 8,
    edges: '{}',
    nodes: [{ nodeId: 'n1', nodeType: 'GENERATION', name: 'Agent', config: '{}' }],
} as DefaultGraphResponse

describe('withDefaultGraph', () => {
    it('puts the System default first, once, and no other agent counts as the default', () => {
        const list = withDefaultGraph([agent('OWN', { isDefault: true }), agent('GRPDEFAULT', { isSystem: true })], defaultGraph)
        expect(list.map((a) => [a.graphId, a.isDefault])).toEqual([['GRPDEFAULT', true], ['OWN', false]])
    })

    it('adds the default graph when the agents list leaves it out, and has none when none is published', () => {
        expect(withDefaultGraph([agent('A')], defaultGraph).map((a) => a.graphId)).toEqual(['GRPDEFAULT', 'A'])
        expect(withDefaultGraph([agent('A', { isDefault: true })], null).map((a) => a.isDefault)).toEqual([false])
    })
})

describe('copyOf', () => {
    it('keeps the steps under their ids as tempIds, never as a default', () => {
        const copy = copyOf(agent('A', { name: 'Title maker', isDefault: true, category: 'TITLE_CREATOR', layout: '{"positions":{}}' }))
        expect(copy).toMatchObject({ name: 'Title maker copy', isDefault: false, category: 'TITLE_CREATOR', entryPoint: 'n1', layout: '{"positions":{}}' })
        expect(copy.nodes).toEqual([{ tempId: 'n1', nodeType: 'GENERATION', name: 'Step', config: '{}' }])
    })
})

describe('agentPath', () => {
    const chain = (count: number): AgentResponse => {
        const ids = Array.from({ length: count }, (_, index) => `s${index}`)
        return agent('LONG', {
            entryPoint: 's0',
            nodes: ids.map((id) => ({ nodeId: id, nodeType: 'GENERATION', name: id.toUpperCase(), config: '{}' })),
            edges: JSON.stringify({ edges: ids.map((id, index) => ({ from: id, to: ids[index + 1] ?? '__end__' })) }),
        })
    }

    it('keeps a short line as it is', () => {
        expect(pathText(agentPath(chain(3)))).toBe('S0 › S1 › S2 › End')
    })

    it('folds a long line after its first step, keeping the last two', () => {
        const path = agentPath(chain(6))
        expect(pathText(path)).toBe('S0 › +3 › S4 › S5 › End')
        expect(stepsSummary(path)).toBe('S0, 3 more, S4, S5')
        expect(path.stepCount).toBe(6)
    })

    it('reads an agent with unreadable edges as its entry step', () => {
        expect(pathText(agentPath(agent('BROKEN', { edges: 'not json' })))).toBe('Step › End')
    })
})
