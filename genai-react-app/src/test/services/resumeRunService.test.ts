import { resumeRun } from '../../services/resumeRunService';
import { endpoints } from '../../config/endpoints';
import { HttpMethod } from '../../constants/http';
import { clearHostRefusal, getHostRefusal } from '../../stores/hostRefusalStore';
import { takeLostChange } from '../../stores/engineStore';

describe('resumeRunService', () => {
    const realFetch = global.fetch;
    afterEach(() => { global.fetch = realFetch; });

    test('POSTs the reply and returns resumed=true', async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ resumed: true }) }) as any;
        const ok = await resumeRun('tok', 'r1', 'c1', { reply: 'yes' });
        expect(ok).toBe(true);
        expect(global.fetch).toHaveBeenCalledWith(
            endpoints.resumeRun('r1', 'c1'),
            expect.objectContaining({
                method: HttpMethod.POST,
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
                body: JSON.stringify({ reply: 'yes' }),
            })
        );
    });

    test('returns false on a non-ok response', async () => {
        clearHostRefusal();
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 }) as any;
        expect(await resumeRun('t', 'r', 'c', {})).toBe(false);
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ code: 'OFFLINE' }) }) as any;
        expect(await resumeRun('t', 'r', 'c', {})).toBe(false);
        expect(getHostRefusal()).toBeNull();
    });

    test.each<[string, () => Promise<unknown>]>([
        ['a plain 500', async () => ({ ok: false, status: 500 })],
        ['no answer at all', async () => { throw new TypeError('Failed to fetch'); }],
    ])('%s: the answer may have arrived, so it is sent once and the person hears that (UA-851)', async (_what, answer) => {
        clearHostRefusal();
        jest.spyOn(console, 'warn').mockImplementation(() => { });
        global.fetch = jest.fn(answer) as any;
        expect(await resumeRun('t', 'r', 'c', {})).toBeNull();
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(getHostRefusal()?.code).toBe('ANSWER_LOST');
    });

    test.each([[502, 'ENGINE_STOPPED', true], [409, 'ACCOUNT_CHANGED', false]])(
        'a %i %s tells the person what became of the answer, in place of "try again" (UA-846, UA-847)', async (status, code, lost) => {
            clearHostRefusal();
            takeLostChange();
            global.fetch = jest.fn().mockResolvedValue({ ok: false, status, json: async () => ({ code }) }) as any;
            expect(await resumeRun('t', 'r', 'c', {})).toBeNull();
            expect(global.fetch).toHaveBeenCalledTimes(1);
            expect(getHostRefusal()?.code).toBe(code);
            expect(takeLostChange()).toBe(lost);
        });

    test('returns false when resumed flag is not true', async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ resumed: false }) }) as any;
        expect(await resumeRun('t', 'r', 'c', {})).toBe(false);
    });

    test('returns true when an ok response body is not JSON', async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => { throw new Error('no json'); } }) as any;
        expect(await resumeRun('t', 'r', 'c', {})).toBe(true);
    });
});
