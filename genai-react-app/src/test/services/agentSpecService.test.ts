import { checkAgentSpec, exportAgentSpec, importAgentSpec } from '../../services/agentSpecService';
import { queryClient } from '../../queryClient';
import { AGENT_DETAIL_QUERY_KEY } from '../../hooks/queries/queryKeys';
import { getInstructions, replaceInstructions } from '../../stores/instructionsStore';
import * as apiUtils from '../../utils/apiUtils';

jest.mock('../../utils/apiUtils', () => ({
    fetchWithRetry: jest.fn(),
}));

const json = (status: number, body: unknown) =>
    ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;

const agent = { graphId: 'graph-new', name: 'Claims', nodes: [], edges: '{}', entryPoint: 'n1', maxIterations: 4, isDefault: false };

describe('importAgentSpec', () => {
    beforeEach(() => {
        (apiUtils.fetchWithRetry as jest.Mock).mockReset();
        queryClient.clear();
        replaceInstructions(null, []);
    });

    test('an imported agent and the instructions it created reach the caches without a reload', async () => {
        const careful = { instructionId: 'INS1', name: 'Careful answers', content: 'Be careful.', version: 1 };
        (apiUtils.fetchWithRetry as jest.Mock)
            .mockResolvedValueOnce(json(200, { agent, instructionsCreated: ['Careful answers'] }))
            .mockResolvedValueOnce(json(200, { instructions: [careful, { instructionId: 'INS2', name: 'Other', version: 1 }] }));

        const result = await importAgentSpec('tok', 'specVersion: 1', 'yaml');

        expect(result).toEqual({ agent });
        expect(queryClient.getQueryData([AGENT_DETAIL_QUERY_KEY, 'graph-new'])).toEqual(agent);
        expect(getInstructions().map(i => i.instructionId)).toEqual(['INS1']);
    });

    test('a spec with issues writes nothing to the caches', async () => {
        (apiUtils.fetchWithRetry as jest.Mock).mockResolvedValueOnce(json(400, { issues: [{ message: 'Bad.' }] }));

        await expect(importAgentSpec('tok', 'x', 'yaml')).resolves.toEqual({ issues: [{ message: 'Bad.' }] });
        expect(queryClient.getQueryData([AGENT_DETAIL_QUERY_KEY, 'graph-new'])).toBeUndefined();
        expect(apiUtils.fetchWithRetry).toHaveBeenCalledTimes(1);
    });
});

describe("the spec's issues and errors in the app's wording", () => {
    const outOfRange = { stepId: null, field: 'maxIterations', line: 3, message: 'x', code: 'AGENT_MAX_ITERATIONS_OUT_OF_RANGE', params: { maxIterations: '0' } };
    const unknown = { stepId: 'answer', field: 'prompt', line: 9, message: 'Something new', code: 'NOT_A_CODE_YET' };

    beforeEach(() => {
        (apiUtils.fetchWithRetry as jest.Mock).mockReset();
    });

    test("the Code view's check shows each issue by its code, the English when the code is new", async () => {
        (apiUtils.fetchWithRetry as jest.Mock).mockResolvedValueOnce(json(200, { valid: false, issues: [outOfRange, unknown], readableKeys: {} }));

        const check = await checkAgentSpec('tok', 'maxIterations: 0', 'yaml', {});

        expect(check.valid).toBe(false);
        expect(check.issues.map(i => i.message)).toEqual(['maxIterations must be between 1 and 100 (got 0).', 'Something new']);
        expect(check.issues[0]).toMatchObject({ field: 'maxIterations', line: 3 });
    });

    test("an import's issues show by their code, and a refusal without issues shows its own message", async () => {
        (apiUtils.fetchWithRetry as jest.Mock)
            .mockResolvedValueOnce(json(400, { error: 'x', code: outOfRange.code, params: outOfRange.params, issues: [outOfRange, unknown] }))
            .mockResolvedValueOnce(json(400, { error: 'x', code: 'AGENT_INVALID' }));

        const withIssues = await importAgentSpec('tok', 'x', 'yaml');
        expect('issues' in withIssues && withIssues.issues.map(i => i.message))
            .toEqual(['maxIterations must be between 1 and 100 (got 0).', 'Something new']);
        await expect(importAgentSpec('tok', 'x', 'yaml')).resolves.toEqual({ issues: [{ message: 'Invalid agent' }] });
    });

    test("a failed request shows the server's message by its code", async () => {
        (apiUtils.fetchWithRetry as jest.Mock)
            .mockResolvedValueOnce(json(404, { error: 'x', code: 'AGENT_GRAPH_NOT_FOUND', params: { graphId: 'g1' } }))
            .mockResolvedValueOnce(json(404, { error: 'Something new', code: 'NOT_A_CODE_YET' }));

        await expect(exportAgentSpec('tok', 'g1', 'yaml')).rejects.toThrow(/^Agent \(graph\) 'g1' not found\.$/);
        await expect(exportAgentSpec('tok', 'g1', 'yaml')).rejects.toThrow(/^Something new$/);
    });
});
