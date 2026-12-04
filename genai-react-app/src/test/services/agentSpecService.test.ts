import { importAgentSpec } from '../../services/agentSpecService';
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
