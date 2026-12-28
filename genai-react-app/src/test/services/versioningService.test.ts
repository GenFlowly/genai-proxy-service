import { commitDraft, discardDraft, getDraft, getVersion, getVersionHistory, restoreVersion, saveDraft, VersioningError } from '../../services/versioningService';
import { endpoints } from '../../config/endpoints';
import * as apiUtils from '../../utils/apiUtils';

jest.mock('../../utils/apiUtils', () => ({
    fetchWithRetry: jest.fn(),
}));

const token = 'tok';
const ok = (body: unknown) => ({ ok: true, json: async () => body });
const call = () => (apiUtils.fetchWithRetry as jest.Mock).mock.calls[0];

describe('versioningService', () => {
    beforeEach(() => jest.clearAllMocks());

    test('history pages with before and limit, under the item kind and its id', async () => {
        (apiUtils.fetchWithRetry as jest.Mock).mockResolvedValueOnce(ok({ publishedVersion: 3, versions: [] }));

        await getVersionHistory(token, 'agents', 'GRP 1', 7, 20);

        expect(call()[0]).toBe(`${endpoints.versioning}/agents/GRP%201/versions?limit=20&before=7`);
        expect(call()[1]).toEqual({ method: 'GET', headers: { Authorization: 'Bearer tok' } });
    });

    test('one version, the draft, and Restore', async () => {
        (apiUtils.fetchWithRetry as jest.Mock)
            .mockResolvedValueOnce(ok({ text: 'v2' }))
            .mockResolvedValueOnce(ok({ publishedVersion: 2, draft: null }))
            .mockResolvedValueOnce(ok({ publishedVersion: 2, draft: { rev: 1 } }));

        await getVersion(token, 'instructions', 'INS1', 2);
        await getDraft(token, 'memories', 'M1');
        await restoreVersion(token, 'agents', 'G1', { version: 1, rev: 4 });

        const urls = (apiUtils.fetchWithRetry as jest.Mock).mock.calls.map(c => [c[0], c[1].method, c[1].body]);
        expect(urls).toEqual([
            [`${endpoints.versioning}/instructions/INS1/versions/2`, 'GET', undefined],
            [`${endpoints.versioning}/memories/M1/draft`, 'GET', undefined],
            [`${endpoints.versioning}/agents/G1/restore`, 'POST', '{"version":1,"rev":4}'],
        ]);
    });

    test('saving, discarding and committing a draft', async () => {
        (apiUtils.fetchWithRetry as jest.Mock)
            .mockResolvedValueOnce(ok({ draft: { rev: 1 } }))
            .mockResolvedValueOnce(ok({ draft: null }))
            .mockResolvedValueOnce(ok({ version: 4 }));

        await saveDraft(token, 'agents', 'G1', { baseVersion: 3, rev: null, snapshot: { name: 'A' } });
        await discardDraft(token, 'agents', 'G1', 2);
        const committed = await commitDraft(token, 'agents', 'G1', { rev: 1, message: 'Why' });

        const calls = (apiUtils.fetchWithRetry as jest.Mock).mock.calls;
        expect(calls[0][1]).toEqual({
            method: 'PUT',
            safeToRepeat: 'draft-save',
            body: '{"baseVersion":3,"rev":null,"snapshot":{"name":"A"}}',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        });
        expect(calls[1][0]).toBe(`${endpoints.versioning}/agents/G1/draft?rev=2`);
        expect(calls[2][0]).toBe(`${endpoints.versioning}/agents/G1/commit`);
        expect(committed).toEqual({ version: 4 });
    });

    test('a discard refused for the revision: done when the draft is gone, or the item that was only its draft; else refused', async () => {
        const refusal = (status: number, code: string) => ({ ok: false, status, statusText: '', json: async () => ({ code }) });
        const fetchMock = apiUtils.fetchWithRetry as jest.Mock;
        const changed = refusal(409, 'VERSION_DRAFT_CHANGED');

        fetchMock.mockResolvedValueOnce(changed).mockResolvedValueOnce(ok({ publishedVersion: 5, draft: null }));
        expect(await discardDraft(token, 'agents', 'G1', 2)).toEqual({ publishedVersion: 5, draft: null });

        fetchMock.mockResolvedValueOnce(changed).mockResolvedValueOnce(refusal(404, 'VERSION_ITEM_NOT_FOUND'));
        expect(await discardDraft(token, 'parts', 'P1', 1)).toEqual({ publishedVersion: 0, draft: null });

        fetchMock.mockResolvedValueOnce(changed).mockResolvedValueOnce(ok({ publishedVersion: 5, draft: { rev: 3 } }));
        await expect(discardDraft(token, 'agents', 'G1', 2)).rejects.toMatchObject({ code: 'VERSION_DRAFT_CHANGED' });

        fetchMock.mockResolvedValueOnce(changed).mockRejectedValueOnce(new TypeError('Failed to fetch'));
        await expect(discardDraft(token, 'agents', 'G1', 2)).rejects.toMatchObject({ code: 'VERSION_DRAFT_CHANGED' });
    });

    test('a restore is read back as done only with a new revision of the version asked for', async () => {
        const fetchMock = apiUtils.fetchWithRetry as jest.Mock;
        fetchMock.mockResolvedValueOnce(ok({ publishedVersion: 5, draft: { rev: 3 } }));
        await restoreVersion(token, 'agents', 'G1', { version: 4, rev: 2 });
        const { readBack } = call()[1];

        const held = (rev: number, restoredFrom: number | null) => fetchMock.mockResolvedValueOnce(ok({ publishedVersion: 5, draft: { rev, restoredFrom }, snapshot: {} }));
        held(3, 4);
        expect(await readBack()).toMatchObject({ draft: { rev: 3 } });
        held(2, 4);
        expect(await readBack()).toBeNull();
        held(3, null);
        expect(await readBack()).toBeNull();
    });

    test('a refused request carries its status, code and translated message', async () => {
        (apiUtils.fetchWithRetry as jest.Mock).mockResolvedValueOnce({
            ok: false, status: 409, statusText: 'Conflict',
            json: async () => ({
                error: 'v4 was committed after your draft started from v3.',
                code: 'VERSION_CHANGED_SINCE_DRAFT',
                params: { base: '3', current: '4' },
            }),
        });

        const error = await commitDraft(token, 'agents', 'G1', { rev: 1 }).catch(e => e);

        expect(error).toBeInstanceOf(VersioningError);
        expect(error.status).toBe(409);
        expect(error.code).toBe('VERSION_CHANGED_SINCE_DRAFT');
        expect(error.message).toBe('v4 was committed after your draft started from v3. Restore v4 or discard your draft to continue.');
    });
});
