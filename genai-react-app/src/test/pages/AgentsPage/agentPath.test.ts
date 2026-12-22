import i18n from '../../../i18n'
import { agentPath, mainRoute, toolLabel } from '../../../pages/AgentsPage/components/agentPath'
import { chainAgent, ownAgent, systemAgent, templateAgent } from './agentFixtures'

const t = i18n.t.bind(i18n)
const summary = (chips: ReturnType<typeof agentPath>['chips']) =>
    chips.map(c => `${c.title} · ${c.kind === 'llm' && c.callsTools ? `↻ ${c.toolCount}` : c.line}`)

describe('agentPath', () => {
    test('a short path shows every step; the answering step with tools carries its tool count', () => {
        const path = agentPath(systemAgent(), t)
        expect(summary(path.chips)).toEqual(['Memory · Memory', 'Agent · ↻ 8'])
        expect(path.stepCount).toBe(2)
        expect(path.callsTools).toBe(true)
        expect(path.maxRounds).toBe(40)
        expect(path.toolChips.map(c => c.label)).toEqual(['Knowledge', 'Web search', 'PDF', 'Todos', 'Files ×3', 'Helpers'])
        expect(path.toolChips.find(c => c.id === 'fs')?.names).toEqual(['fs_write', 'fs_read', 'fs_list'])
        expect(path.toolNames).toHaveLength(8)
        expect(path.toolStepCount).toBe(1)
        expect(path.helperCount).toBe(3)
    })

    test('a long path keeps its first step, the answer and its last step; the rest fold with their ↻ count', () => {
        const path = agentPath(templateAgent(), t)
        expect(path.chips.map(c => c.title)).toEqual(['3 vendors', '+5 steps', 'Report', 'Reviewer'])
        expect(path.chips.map(c => c.line)).toEqual(['For each', '', 'Answers', 'LLM Loop'])
        // Extract, Align, Each disputed claim, Check evidence (inside it) and Revise (a branch).
        const folded = path.chips[1]
        expect(folded.hiddenCount).toBe(5)
        expect(folded.hiddenToolSteps).toBe(2)
        expect(path.stepCount).toBe(9)
        expect(path.toolChips.map(c => c.label)).toEqual(['Similarity', 'Web search'])
        expect(path.toolStepCount).toBe(2)
        expect(path.helperCount).toBe(1)
    })

    test('a step that is not the answer still shows its tool loop, and a Loop shows its cap and ↻', () => {
        const path = agentPath(ownAgent(), t)
        // Route, Plan and the branch-only Quick answer fold; Drafting holds the answer step.
        expect(path.chips.map(c => c.title)).toEqual(['Classify', '+3 steps', 'Drafting', 'Review'])
        const [classify, folded, drafting, review] = path.chips
        expect(classify).toMatchObject({ kind: 'llm', line: 'LLM Loop', callsTools: true, toolCount: 6 })
        expect(folded).toMatchObject({ hiddenCount: 3, hiddenToolSteps: 0 })
        expect(drafting).toMatchObject({ kind: 'loop', line: 'Loop · ≤ 3', callsTools: true })
        expect(review).toMatchObject({ kind: 'human', line: 'Human check', callsTools: false })
        expect(path.stepCount).toBe(8)
        expect(path.toolChips.map(c => c.label)).toEqual(['Web search', 'PDF', 'Todos', 'Files ×3'])
        expect(path.toolStepCount).toBe(2)
    })

    test('the path stays at most four chips, whatever the size', () => {
        expect(agentPath(chainAgent(1), t).chips.map(c => c.title)).toEqual(['Step 1'])
        expect(agentPath(chainAgent(5), t).chips.map(c => c.title)).toEqual(['Step 1', '+3 steps', 'Step 5'])
        const hundred = agentPath(chainAgent(100), t)
        expect(hundred.chips.map(c => c.title)).toEqual(['Step 1', '+98 steps', 'Step 100'])
        expect(hundred.chips[1].hiddenToolSteps).toBe(3)
        expect(hundred.stepCount).toBe(100)
    })

    test('an agent with no tools has no loop and no tool chips', () => {
        const path = agentPath(chainAgent(1), t)
        expect(path.callsTools).toBe(false)
        expect(path.toolChips).toEqual([])
    })

    test('a routing step follows its first route; a route that ends the run ends the main line there', () => {
        expect(mainRoute({ false: 'b', true: 'a' })).toBe('a')
        expect(mainRoute({ __default__: 'z', deep: 'y' })).toBe('y')
        expect(mainRoute({ approved: '__end__', fixable: 'revise' })).toBeNull()
    })

    test('a Route step reads as Route, and the path goes on down its main route', () => {
        const agent = chainAgent(2)
        agent.nodes = [...agent.nodes, { ...agent.nodes[0], nodeId: 'gate', nodeType: 'ROUTE', name: 'Check the draft', config: '{"paths":[]}' }]
        agent.edges = JSON.stringify({
            edges: [{ from: 's1', to: 'gate' }, { from: 's2', to: '__end__' }],
            conditional_edges: [{ from: 'gate', condition_type: 'rules', routes: { path_1: 's2', __default__: 's2' } }],
        })
        const path = agentPath(agent, t)
        expect(path.chips.map(c => [c.title, c.line, c.kind])).toEqual([
            ['Step 1', 'LLM Loop', 'llm'],
            ['Check the draft', 'Route', 'route'],
            ['Step 2', 'Answers', 'llm'],
        ])
    })

    test('a For each is named by its items', () => {
        const base = templateAgent()
        const named = (name: string, config: object) =>
            agentPath({
                ...base,
                nodes: base.nodes.map(n => (n.nodeId === 'per_vendor' ? { ...n, name, config: JSON.stringify({ ...config, steps: ['answer'] }) } : n)),
            }, t).chips[0].title
        expect(named('Each vendor answers', { items: [{ vendor: 'openai', model: 'a' }, { vendor: 'xai', model: 'b' }] })).toBe('2 vendors')
        expect(named('For each claim', { itemsFrom: 'disputed' })).toBe('Each claim')
        expect(named('Answers', { itemsFrom: 'claims' })).toBe('Each claim')
        expect(named('Cities', { items: [{ city: 'Kyoto' }] })).toBe('1 city')
    })
})

test('the built-in tools read in plain words; an unknown one by its name', () => {
    expect(toolLabel('read_conversation_turn', t)).toBe('Read an earlier turn')
    expect(toolLabel('ask_user', t)).toBe('Ask the person')
    expect(toolLabel('my_lookup', t)).toBe('My lookup')
})
