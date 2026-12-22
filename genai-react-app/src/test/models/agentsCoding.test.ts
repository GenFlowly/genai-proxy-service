import { AGENT_CATEGORIES, Agent, agentCategory, hasCodingAgentStep, isCodingAgentSelected } from '../../models/agents.models';

const agent = (graphId: string, nodeTypes: string[], extra: Partial<Agent> = {}) =>
    ({ graphId, name: graphId, isDefault: false, isSystem: false, nodes: nodeTypes.map((nodeType, i) => ({ nodeId: `N${i}`, nodeType, name: nodeType, config: '{}' })), ...extra } as unknown as Agent);

describe('isCodingAgentSelected', () => {
    const coder = agent('CODER', ['GENERATION', 'CODING_AGENT']);
    const plain = agent('PLAIN', ['MEMORY', 'GENERATION'], { isDefault: true });
    test('the picked agent decides', () => {
        expect(isCodingAgentSelected([coder, plain], 'CODER')).toBe(true);
        expect(isCodingAgentSelected([coder, plain], 'PLAIN')).toBe(false);
    });
    test('with no pick, the default agent decides', () => {
        expect(isCodingAgentSelected([coder, plain], null)).toBe(false);
        expect(isCodingAgentSelected([{ ...coder, isDefault: true } as Agent, { ...plain, isDefault: false } as Agent], null)).toBe(true);
    });
    test('no agents, no coding agent', () => {
        expect(isCodingAgentSelected([], 'CODER')).toBe(false);
    });
});

describe('the Code category', () => {
    test('an agent with a Coding agent step is CODE, whatever its category says', () => {
        expect(agentCategory(agent('A', ['GENERATION', 'CODING_AGENT'], { category: 'CONVERSATION' }))).toBe('CODE');
        expect(agentCategory(agent('B', ['CODING_AGENT'], { category: 'MEMORY' }))).toBe('CODE');
        expect(agentCategory(agent('C', ['CODING_AGENT']))).toBe('CODE');
    });
    test('without one, the stored category, else Conversation', () => {
        expect(agentCategory(agent('A', ['GENERATION'], { category: 'MEMORY' }))).toBe('MEMORY');
        expect(agentCategory(agent('B', ['GENERATION']))).toBe('CONVERSATION');
    });
    test('hasCodingAgentStep looks at every step, and copes with no steps', () => {
        expect(hasCodingAgentStep({ nodes: agent('A', ['MEMORY', 'GENERATION', 'CODING_AGENT']).nodes })).toBe(true);
        expect(hasCodingAgentStep({ nodes: agent('B', ['MEMORY', 'GENERATION']).nodes })).toBe(false);
        expect(hasCodingAgentStep({ nodes: [] })).toBe(false);
        expect(hasCodingAgentStep({} as Agent)).toBe(false);
    });
    test('Code comes right after Conversation', () => {
        expect(AGENT_CATEGORIES.slice(0, 2)).toEqual(['CONVERSATION', 'CODE']);
    });
});
