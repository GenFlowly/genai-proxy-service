import { act, renderHook } from '@testing-library/react';
import { useDraftAutosave } from '../../hooks/useDraftAutosave';
import * as versioningService from '../../services/versioningService';

jest.mock('../../services/versioningService', () => ({
    ...jest.requireActual('../../services/versioningService'),
    saveDraft: jest.fn(),
    discardDraft: jest.fn(),
}));

const getToken = () => Promise.resolve('tok');

describe('useDraftAutosave', () => {
    let published = false;

    beforeEach(() => {
        jest.useFakeTimers();
        published = false;
        (versioningService.saveDraft as jest.Mock).mockImplementation(async (_t, _k, _id, req) => ({
            publishedVersion: 3, draft: { baseVersion: req.baseVersion, rev: (req.rev ?? 0) + 1, updatedAt: 'now' },
        }));
        (versioningService.discardDraft as jest.Mock).mockResolvedValue({ publishedVersion: 3, draft: null });
    });

    afterEach(() => jest.useRealTimers());

    const render = () => renderHook(() => useDraftAutosave<{ text: string }>({
        type: 'instructions', id: 'INS1', getToken, matchesPublished: () => published, same: (a, b) => a.text === b.text,
    }));

    test('saves once edits pause, the newest only, with the version it started from', async () => {
        const { result } = render();
        act(() => result.current.reset({ baseVersion: 3, rev: null }));

        act(() => result.current.schedule({ text: 'a' }));
        act(() => result.current.schedule({ text: 'ab' }));
        expect(versioningService.saveDraft).not.toHaveBeenCalled();
        await act(async () => { jest.advanceTimersByTime(1000); });
        await act(async () => { await result.current.flush(); });

        expect(versioningService.saveDraft).toHaveBeenCalledTimes(1);
        expect(versioningService.saveDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS1', { baseVersion: 3, rev: null, snapshot: { text: 'ab' } });
        expect(result.current.status).toBe('saved');
        expect(result.current.hasDraft).toBe(true);
    });

    test('the next save replaces the draft it saved; the same snapshot is not sent twice', async () => {
        const { result } = render();
        act(() => result.current.reset({ baseVersion: 3, rev: 4, snapshot: { text: 'kept' } }));

        act(() => result.current.schedule({ text: 'kept' }));
        await act(async () => { await result.current.flush(); });
        expect(versioningService.saveDraft).not.toHaveBeenCalled();

        act(() => result.current.schedule({ text: 'new' }));
        await act(async () => { expect(await result.current.flush()).toBe(5); });
        expect((versioningService.saveDraft as jest.Mock).mock.calls[0][3]).toEqual({ baseVersion: 3, rev: 4, snapshot: { text: 'new' } });
    });

    test('back to the published item drops the draft', async () => {
        const { result } = render();
        act(() => result.current.reset({ baseVersion: 3, rev: 4 }));
        published = true;

        act(() => result.current.schedule({ text: 'as published' }));
        await act(async () => { expect(await result.current.flush()).toBeNull(); });

        expect(versioningService.discardDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS1', 4);
        expect(result.current.hasDraft).toBe(false);
    });

    test('the draft it drops is the one at the revision it had then, whatever is opened while it waits to be sent', async () => {
        let haveToken = (_token: string) => {};
        const { result } = renderHook(() => useDraftAutosave<{ text: string }>({
            type: 'instructions', id: 'INS1', getToken: () => new Promise(resolve => { haveToken = resolve; }), matchesPublished: () => true, same: (a, b) => a.text === b.text,
        }));
        act(() => result.current.reset({ baseVersion: 3, rev: 4 }));
        act(() => result.current.schedule({ text: 'as published' }));
        await act(async () => { jest.advanceTimersByTime(1000); });
        act(() => result.current.reset({ baseVersion: 3, rev: null }));
        await act(async () => { haveToken('tok'); });
        expect((versioningService.discardDraft as jest.Mock).mock.calls).toEqual([['tok', 'instructions', 'INS1', 4]]);
    });

    test('a failed save says so, and flush rejects with why', async () => {
        (versioningService.saveDraft as jest.Mock).mockRejectedValueOnce(new Error('Your draft was saved somewhere else.'));
        const { result } = render();
        act(() => result.current.reset({ baseVersion: 3, rev: null }));

        act(() => result.current.schedule({ text: 'x' }));
        await act(async () => {
            await expect(result.current.flush()).rejects.toThrow('Your draft was saved somewhere else.');
        });
        expect(result.current.status).toBe('failed');
        expect(result.current.error).toBe('Your draft was saved somewhere else.');
    });

    test("flush rejects with the save's own error, so crash reports see its code rather than its text", async () => {
        const refusal = Object.assign(new Error('The draft of "Patient notes" changed meanwhile.'), { name: 'VersioningError', status: 409, code: 'DRAFT_CONFLICT' });
        (versioningService.saveDraft as jest.Mock).mockRejectedValueOnce(refusal);
        const { result } = render();
        act(() => result.current.reset({ baseVersion: 3, rev: null }));

        act(() => result.current.schedule({ text: 'x' }));
        await act(async () => {
            await expect(result.current.flush()).rejects.toBe(refusal);
        });
        expect(result.current.error).toBe('The draft of "Patient notes" changed meanwhile.');
    });

    test('an edit still waiting counts as unsaved, and leaving saves it', async () => {
        const { result, unmount } = render();
        act(() => result.current.reset({ baseVersion: 3, rev: null }));

        act(() => result.current.schedule({ text: 'last edit' }));
        expect(result.current.unsaved()).toBe(true);
        unmount();
        await act(async () => { await Promise.resolve(); });

        expect(versioningService.saveDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS1', { baseVersion: 3, rev: null, snapshot: { text: 'last edit' } });
    });
});
