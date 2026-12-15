import type { HelperDraft } from '@genflowly/component-library';
import { saveHelper } from '../../services/helpersService';
import * as apiUtils from '../../utils/apiUtils';

jest.mock('../../utils/apiUtils', () => ({
    fetchWithRetry: jest.fn(),
}));

const json = (status: number, body: unknown) =>
    ({ ok: status < 300, status, statusText: 'Bad Request', json: async () => body }) as unknown as Response;

describe('saveHelper', () => {
    beforeEach(() => {
        (apiUtils.fetchWithRetry as jest.Mock).mockReset();
    });

    test("a refused helper shows the server's message by its code, the English when the code is new", async () => {
        (apiUtils.fetchWithRetry as jest.Mock)
            .mockResolvedValueOnce(json(400, { error: 'x', code: 'INVALID_REQUEST_FORMAT' }))
            .mockResolvedValueOnce(json(400, { error: 'A helper needs a name.', code: 'NOT_A_CODE_YET' }));

        const draft = { name: '' } as unknown as HelperDraft;
        await expect(saveHelper('tok', draft)).rejects.toThrow(/^Invalid request format$/);
        await expect(saveHelper('tok', draft)).rejects.toThrow(/^A helper needs a name\.$/);
    });

    test('a refusal without a body shows the status', async () => {
        (apiUtils.fetchWithRetry as jest.Mock).mockResolvedValueOnce({
            ok: false, status: 502, statusText: 'Bad Gateway', json: async () => { throw new Error('not JSON') },
        });

        await expect(saveHelper('tok', { name: 'h' } as unknown as HelperDraft)).rejects.toThrow('Saving the helper failed: 502 Bad Gateway');
    });
});
