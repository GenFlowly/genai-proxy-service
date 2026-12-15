import { Agent, isCodingAgentSelected } from '../../models/agents.models';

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
