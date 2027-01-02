import { takeLostChange } from '../../stores/engineStore';
import { fetchWithRetry, retryAfterMs } from '../../utils/apiUtils';
import { startChange } from '../../utils/changeOrder';
import { clearHostRefusal, getHostRefusal } from '../../stores/hostRefusalStore';
import { setPageAccount } from '../../utils/accountFetch';
import { hostToken } from '../../utils/macBridge';
import { setConnectivity } from '../../stores/connectivityStore';
import { queryClient } from '../../queryClient';
import { CONVERSATION_LIST_CHANGED_EVENT } from '../../constants/events';

describe('fetchWithRetry', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
        // Use real timers with small backoff for reliable testing of async flows
        jest.useRealTimers();
        jest.spyOn(console, 'warn').mockImplementation(() => { });
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
    });

    it('should return response immediately on success (200 OK)', async () => {
        (global.fetch as jest.Mock).mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ data: 'success' }),
        });

        const response = await fetchWithRetry('https://api.example.com/data');
        expect(response.status).toBe(200);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('should not retry on non-retryable error status (e.g., 404)', async () => {
        (global.fetch as jest.Mock).mockResolvedValue({
            ok: false,
            status: 404,
        });

        const response = await fetchWithRetry('https://api.example.com/data');
        expect(response.status).toBe(404);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('should retry on retryable status codes (e.g., 500)', async () => {
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce({ ok: false, status: 500 }) // Fail 1
            .mockResolvedValueOnce({ ok: false, status: 500 }) // Fail 2
            .mockResolvedValueOnce({ ok: true, status: 200 }); // Success 3

        const promise = fetchWithRetry('https://api.example.com/data', { retries: 3, backoff: 1 });

        const response = await promise;
        expect(response.status).toBe(200);
        expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('should exhaust retries and return last response if all fail', async () => {
        (global.fetch as jest.Mock).mockResolvedValue({
            ok: false,
            status: 503,
        });

        const promise = fetchWithRetry('https://api.example.com/data', { retries: 2, backoff: 1 });

        const response = await promise;
        expect(response.status).toBe(503);
        expect(global.fetch).toHaveBeenCalledTimes(3); // Initial + 2 retries
    });

    it('should retry on network errors (fetch throws)', async () => {
        (global.fetch as jest.Mock)
            .mockRejectedValueOnce(new Error('Network Error'))
            .mockResolvedValueOnce({ ok: true, status: 200 });

        const promise = fetchWithRetry('https://api.example.com/data', { retries: 2, backoff: 1 });

        const response = await promise;
        expect(response.status).toBe(200);
        expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('should throw error if retries exhausted on network error', async () => {
        (global.fetch as jest.Mock).mockRejectedValue(new Error('Persistent Network Error'));

        const promise = fetchWithRetry('https://api.example.com/data', { retries: 2, backoff: 1 });

        await expect(promise).rejects.toThrow('Persistent Network Error');
        expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('should not retry on 403 Forbidden', async () => {
        (global.fetch as jest.Mock).mockResolvedValue({
            ok: false,
            status: 403,
        });

        const response = await fetchWithRetry('https://api.example.com/data', { retries: 3, backoff: 1 });
        expect(response.status).toBe(403);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('should not retry a deliberate abort (AbortError rethrows immediately)', async () => {
        // Re-issuing an aborted request would restart the very generation the
        // user just stopped (and bill for it) — the abort must surface at once.
        const abortError: any = new Error('The user aborted a request.');
        abortError.name = 'AbortError';
        (global.fetch as jest.Mock).mockRejectedValue(abortError);

        const promise = fetchWithRetry('https://api.example.com/data', { retries: 3, backoff: 1 });

        await expect(promise).rejects.toBe(abortError);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('should not retry when the provided signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        (global.fetch as jest.Mock).mockRejectedValue(new TypeError('aborted'));

        const promise = fetchWithRetry('https://api.example.com/data', {
            retries: 3,
            backoff: 1,
            signal: controller.signal,
        });

        await expect(promise).rejects.toThrow();
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    const coded = (status: number, body: object) => {
        const response = { ok: false, status, json: async () => body, clone: () => response };
        return response;
    };

    it.each([
        [429, { error: 'limit', code: 'LIMIT_REACHED', params: { cap: 'daily_usd', resetsAt: '2026-12-17T00:00:00Z' } }],
        [503, { error: 'no provider', code: 'NO_PLATFORM_KEY' }],
    ])('returns a %s PAYGO refusal at once, since a retry cannot change it', async (status, body) => {
        (global.fetch as jest.Mock).mockResolvedValue(coded(status, body));

        const response = await fetchWithRetry('https://api.example.com/data', { retries: 3, backoff: 1 });

        expect(response.status).toBe(status);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('asks once for a search that failed at its vendor: the server tried already', async () => {
        global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'SEARCH_UNAVAILABLE' }), { status: 502 }));
        const response = await fetchWithRetry('https://api.example.com/search?q=x', { retries: 3, backoff: 1 });
        expect(response.status).toBe(502);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('still retries a 503 that is not a PAYGO refusal', async () => {
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce(coded(503, { error: 'busy', code: 'SOMETHING_ELSE' }))
            .mockResolvedValueOnce({ ok: true, status: 200 });

        const response = await fetchWithRetry('https://api.example.com/data', { retries: 2, backoff: 1 });

        expect(response.status).toBe(200);
        expect(global.fetch).toHaveBeenCalledTimes(2);
    });
});

describe('the account a call is made for stays the same at every try (UA-846)', () => {
    beforeEach(() => {
        clearHostRefusal();
        jest.spyOn(console, 'warn').mockImplementation(() => { });
    });
    afterEach(() => jest.restoreAllMocks());

    const answer = (status: number, body: object = {}, headers: Record<string, string> = {}) =>
        ({ ok: status < 400, status, json: async () => body, clone() { return this; }, headers: { get: (name: string) => headers[name] ?? null } });

    it('sends the token it was given with every try, in the browser as in the Mac app, also when another one is to be had by then', async () => {
        let current = 'token-of-ana';
        const seen: (string | null)[] = [];
        global.fetch = jest.fn(async (_url: string, init: RequestInit) => {
            seen.push(new Headers(init.headers).get('Authorization'));
            current = 'token-of-ben';
            if (seen.length === 1) return answer(502);
            if (seen.length === 2) return answer(503, { code: 'ENGINE_STARTING' }, { 'Retry-After': '0' });
            if (seen.length === 3) throw new TypeError('Failed to fetch');
            return answer(200);
        }) as unknown as typeof fetch;

        await fetchWithRetry('/api/v1/project/pin', { method: 'POST', safeToRepeat: 'pin', headers: { Authorization: `Bearer ${current}` }, body: '{}', backoff: 1 });

        expect(seen).toEqual(Array(4).fill('Bearer token-of-ana'));
        expect(current).toBe('token-of-ben');
    });

    const refused = () => { global.fetch = jest.fn().mockResolvedValue(answer(409, { error: 'x', code: 'ACCOUNT_CHANGED' })) as unknown as typeof fetch; };

    it.each<[string, object, boolean]>([
        ['a change the person asked for', { method: 'POST' }, true],
        ['a deletion', { method: 'DELETE' }, true],
        ['a message, whose reply card left the page with its account', { method: 'POST', notice: false }, true],
        ['a change the page makes by itself', { method: 'POST', background: true }, false],
        ['a read', {}, false],
        ['a read that says so', { method: 'GET' }, false],
    ])('a call the host refuses for its account is not repeated; the person hears of it: %s', async (_what, init, told) => {
        refused();
        const response = await fetchWithRetry('/api/v1/x', { retries: 3, backoff: 1, ...init });
        expect(response.status).toBe(409);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(getHostRefusal()?.code ?? null).toBe(told ? 'ACCOUNT_CHANGED' : null);
        expect((global.fetch as jest.Mock).mock.calls[0][1]).not.toHaveProperty('background');
    });
});

describe('a change is not sent again over a newer one of the same thing (UA-851)', () => {
    const answer = (status: number, body: object = {}, headers: Record<string, string> = {}) => async () => new Response(JSON.stringify(body), { status, headers });
    const lost = async () => { throw new TypeError('Failed to fetch'); };
    const REPLACED = { code: 'CHANGE_REPLACED', message: 'A newer change took the place of this one.' };

    beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => { }); });
    afterEach(() => { jest.restoreAllMocks(); clearHostRefusal(); });

    it.each<[string, () => Promise<Response>, object]>([
        ['an unexpected failure', answer(500), { safeToRepeat: 'setting' }],
        ['a lost connection', lost, { safeToRepeat: 'setting' }],
        ['a server too busy to begin', answer(503, { code: 'SERVER_BUSY' }), {}],
        ["the Mac app's engine, still starting", answer(503, { code: 'ENGINE_STARTING' }, { 'Retry-After': '0' }), {}],
    ])('%s: it gives up, without a notice', async (_what, first, options) => {
        global.fetch = jest.fn().mockImplementationOnce(first).mockImplementation(answer(200)) as unknown as typeof fetch;
        const older = fetchWithRetry('/v1/x', { method: 'POST', body: '60', backoff: 20, changes: startChange('x'), ...options });
        await new Promise(resolve => setTimeout(resolve, 0));
        startChange('y');
        startChange('x');
        await expect(older).rejects.toMatchObject(REPLACED);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(getHostRefusal()).toBeNull();
    });

    it('one of several things is enough', async () => {
        global.fetch = jest.fn().mockImplementation(answer(200)) as unknown as typeof fetch;
        const changes = startChange('x', 'y');
        startChange('y');
        await expect(fetchWithRetry('/v1/x', { method: 'POST', changes })).rejects.toMatchObject(REPLACED);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('its own answer still counts when a newer one begins meanwhile', async () => {
        global.fetch = jest.fn().mockImplementation(answer(400, { code: 'X' })) as unknown as typeof fetch;
        const older = fetchWithRetry('/v1/x', { method: 'POST', changes: startChange('x') });
        startChange('x');
        expect((await older).status).toBe(400);
        const [, init] = (global.fetch as jest.Mock).mock.calls[0];
        expect(init).toEqual({ method: 'POST' });
    });
});

describe('fetchWithRetry and a host refusal (I-9 rule 39)', () => {
    const refusal = (status: number, body: object, headers: Record<string, string> = {}) => {
        const response = {
            ok: false, status, json: async () => body, clone: () => response,
            headers: { get: (name: string) => headers[name] ?? null },
        };
        return response;
    };

    beforeEach(() => {
        global.fetch = jest.fn();
        clearHostRefusal();
        jest.spyOn(console, 'warn').mockImplementation(() => { });
    });

    afterEach(() => jest.restoreAllMocks());

    it.each([
        [503, 'OFFLINE', { feature: 'sharing' }],
        [401, 'LOGIN_REQUIRED', { feature: 'sharing' }],
        [501, 'NOT_IMPLEMENTED_LOCALLY', { handler: 'x' }],
    ])('returns a %s %s at once, with no retry, and classifies it', async (status, code, params) => {
        (global.fetch as jest.Mock).mockResolvedValue(refusal(status, { error: 'no', code, params }));
        const started = Date.now();

        const response = await fetchWithRetry('https://api.example.com/data', { retries: 3, backoff: 1000 });

        expect(response.status).toBe(status);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(Date.now() - started).toBeLessThan(100);
        expect(getHostRefusal()).toMatchObject({ code, params });
    });

    it("tells the person on the page nothing of what another account's call needed, only what became of its change (UA-852)", async () => {
        const call = (method: string) => fetchWithRetry('https://api.example.com/data', { method, headers: { Authorization: `Bearer ${hostToken('local')}` } });
        try {
            for (const [onPage, told] of [['cust-b', null], ['local', 'LOGIN_REQUIRED']] as const) {
                setPageAccount(hostToken(onPage));
                (global.fetch as jest.Mock).mockResolvedValue(refusal(401, { code: 'LOGIN_REQUIRED', params: { feature: 'sharing' } }));
                await call('GET');
                expect(getHostRefusal()?.code ?? null).toBe(told);
            }
            setPageAccount(hostToken('cust-b'));
            (global.fetch as jest.Mock).mockResolvedValue(refusal(409, { code: 'ACCOUNT_CHANGED' }));
            await call('DELETE');
            expect(getHostRefusal()?.code).toBe('ACCOUNT_CHANGED');
        } finally {
            setPageAccount(undefined);
        }
    });

    const NOT_DONE = 'LEFT_CHANGE_NOT_DONE';
    const UNKNOWN = 'LEFT_CHANGE_UNKNOWN';
    const failed = (status: number, body: object = {}) => refusal(status, body, { 'Retry-After': '0' });
    const noAnswer = new TypeError('Failed to fetch');

    /** Each with the answers it gets until its account leaves the page, which is while the last of them is on its way. */
    it.each<[string, object, (object | Error)[], string | null]>([
        ['refused', { method: 'DELETE' }, [failed(404, { code: 'NOT_FOUND' })], NOT_DONE],
        ['refused, whose card is gone', { method: 'POST', notice: false }, [failed(400)], NOT_DONE],
        ['over the limit of its plan', { method: 'POST' }, [failed(429, { code: 'LIMIT_REACHED' })], NOT_DONE],
        ['that needed a sign-in', { method: 'POST' }, [failed(401, { code: 'LOGIN_REQUIRED', params: { feature: 'sharing' } })], NOT_DONE],
        ['an engine never started for', { method: 'POST' }, [failed(503, { code: 'ENGINE_STARTING' }), failed(503, { code: 'ENGINE_STARTING' })], NOT_DONE],
        ['that waits for a starting engine', { method: 'POST' }, [failed(503, { code: 'ENGINE_STARTING' })], NOT_DONE],
        ['that waits because the server was busy', { method: 'POST' }, [failed(429, { code: 'RATE_LIMITED' })], NOT_DONE],
        ['that waits after a server error', { method: 'POST', safeToRepeat: 'share' }, [failed(500)], UNKNOWN],
        ['that waits after no answer', { method: 'POST', safeToRepeat: 'share' }, [noAnswer], UNKNOWN],
        ['the Mac app got no answer to', { method: 'POST' }, [failed(502, { code: 'ANSWER_LOST' })], UNKNOWN],
        ['with no answer, whose card is gone', { method: 'POST', notice: false }, [noAnswer], UNKNOWN],
        ['refused for its account', { method: 'POST' }, [failed(409, { code: 'ACCOUNT_CHANGED' })], 'ACCOUNT_CHANGED'],
        ['the server failed at', { method: 'POST', retries: 0 }, [failed(500, { code: 'INTERNAL_ERROR' })], UNKNOWN],
        ['a gateway answered for', { method: 'POST', retries: 0 }, [failed(504)], UNKNOWN],
        ['the cloud was out of reach for', { method: 'POST' }, [failed(503, { code: 'OFFLINE', params: { feature: 'account' } })], UNKNOWN],
        ['the engine stopped with, whose card is gone', { method: 'POST', notice: false }, [failed(502, { code: 'ENGINE_STOPPED' })], UNKNOWN],
        ['with no answer', { method: 'POST', safeToRepeat: 'share', retries: 1 }, [noAnswer, noAnswer], UNKNOWN],
        ['with no answer, then refused', { method: 'POST', safeToRepeat: 'share' }, [noAnswer, failed(404)], UNKNOWN],
        ['the server failed at, then refused for its account', { method: 'POST', safeToRepeat: 'share' }, [failed(500), failed(409, { code: 'ACCOUNT_CHANGED' })], UNKNOWN],
        ['the page made by itself', { method: 'POST', background: true }, [failed(400)], null],
        ['the page made by itself that waits', { method: 'POST', background: true, safeToRepeat: 'read-mark' }, [failed(500)], null],
        ['that is none but a read', { method: 'GET', retries: 0 }, [failed(500)], null],
        ['that is none but a read that waits', { method: 'GET' }, [failed(500)], null],
        ['that was stopped', { method: 'POST' }, [new DOMException('stopped', 'AbortError')], null],
        ['that was done', { method: 'POST' }, [{ ok: true, status: 200 }], null],
    ])('a change of the account before is told in words that name nothing of it, and only when it failed (UA-852): one %s', async (_what, init, answers, told) => {
        const call = async (next: string) => {
            clearHostRefusal();
            setPageAccount(hostToken('cust-a'));
            const answer = (global.fetch as jest.Mock).mockReset();
            answers.forEach((each, i) => answer.mockImplementationOnce(async () => {
                if (i === answers.length - 1) setPageAccount(hostToken(next));
                if (each instanceof Error || each instanceof DOMException) throw each;
                return each;
            }));
            await fetchWithRetry('https://api.example.com/data', { backoff: 1, ...init, headers: { Authorization: `Bearer ${hostToken('cust-a')}` } }).catch(() => undefined);
            if (next !== 'cust-a') expect(answer).toHaveBeenCalledTimes(answers.length);
            return getHostRefusal();
        };
        try {
            const next = await call('cust-b');
            expect(next?.code ?? null).toBe(told);
            expect(next?.params ?? null).toBeNull();
            expect([NOT_DONE, UNKNOWN]).not.toContain((await call('cust-a'))?.code);
        } finally {
            setPageAccount(undefined);
        }
    });

    it('leaves the notice out when the caller shows the refusal itself', async () => {
        (global.fetch as jest.Mock).mockResolvedValue(refusal(401, { code: 'LOGIN_REQUIRED', params: { feature: 'steps' } }));

        const response = await fetchWithRetry('https://api.example.com/data', { notice: false });

        expect(response.status).toBe(401);
        expect(getHostRefusal()).toBeNull();
    });

    it('waits once for a starting engine, as long as its Retry-After asks, then asks again', async () => {
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce(refusal(503, { code: 'ENGINE_STARTING' }, { 'Retry-After': '0' }))
            .mockResolvedValueOnce({ ok: true, status: 200 });

        const response = await fetchWithRetry('https://api.example.com/data', { retries: 1 });

        expect(response.status).toBe(200);
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(getHostRefusal()).toBeNull();
    });

    it('asks once, also of a starting engine, for a caller that wants no repeat (UA-847)', async () => {
        (global.fetch as jest.Mock).mockResolvedValue(refusal(503, { code: 'ENGINE_STARTING' }, { 'Retry-After': '0' }));

        const response = await fetchWithRetry('https://api.example.com/data', { method: 'POST', retries: 0 });

        expect(response.status).toBe(503);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it.each<[string, object, boolean]>([
        ['a change the person asked for', { method: 'POST' }, true],
        ['a deletion', { method: 'DELETE' }, true],
        ['a message, whose reply card says it', { method: 'POST', notice: false }, false],
        ['a change the page makes by itself', { method: 'POST', background: true }, false],
    ])('a change the engine stopped with is never repeated, as it may have been done (UA-847): %s', async (_what, init, told) => {
        takeLostChange();
        (global.fetch as jest.Mock).mockResolvedValue(refusal(502, { code: 'ENGINE_STOPPED' }));

        const response = await fetchWithRetry('https://api.example.com/data', { retries: 3, backoff: 1, ...init });

        expect(response.status).toBe(502);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(getHostRefusal()?.code ?? null).toBe(told ? 'ENGINE_STOPPED' : null);
        expect(takeLostChange()).toBe(true);
    });

    it('returns a second ENGINE_STARTING to the caller and classifies it', async () => {
        (global.fetch as jest.Mock).mockResolvedValue(refusal(503, { code: 'ENGINE_STARTING' }, { 'Retry-After': '0' }));

        const response = await fetchWithRetry('https://api.example.com/data', { retries: 3, backoff: 1000 });

        expect(response.status).toBe(503);
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(getHostRefusal()?.code).toBe('ENGINE_STARTING');
    });

    it('reads Retry-After in seconds, else the retryAfterMs param, and caps the wait', () => {
        const response = (header: string | null) => ({ headers: { get: () => header } }) as unknown as Response;
        expect(retryAfterMs(response('2'), null)).toBe(2000);
        expect(retryAfterMs(response(null), { params: { retryAfterMs: '750' } })).toBe(750);
        expect(retryAfterMs(response('3600'), null)).toBe(10_000);
    });
});

describe('a change is sent again only when the server did nothing of it (UA-851)', () => {
    const url = 'https://api.example.com/v1/project';
    const change = { method: 'POST', body: '{}', retries: 3, backoff: 1 };
    const answer = (status: number, body?: object) => {
        const response = {
            ok: status < 400, status, clone: () => response, headers: { get: () => null },
            json: async () => { if (!body) throw new SyntaxError('not JSON'); return body; },
        };
        return response;
    };
    const refreshed = jest.fn();
    let online: jest.SpyInstance;

    beforeEach(() => {
        clearHostRefusal();
        setConnectivity({ internet: true, cloud: true });
        jest.spyOn(console, 'warn').mockImplementation(() => { });
        jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue();
        online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
        refreshed.mockClear();
        window.addEventListener(CONVERSATION_LIST_CHANGED_EVENT, refreshed);
    });
    afterEach(() => {
        window.removeEventListener(CONVERSATION_LIST_CHANGED_EVENT, refreshed);
        setConnectivity({ internet: true, cloud: true });
        jest.restoreAllMocks();
    });

    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    const tries = () => (global.fetch as jest.Mock).mock.calls.length;
    const serve = (...answers: (() => Promise<unknown>)[]) => {
        const last = answers[answers.length - 1];
        global.fetch = jest.fn(() => (answers.length > 1 ? answers.shift()! : last)()) as unknown as typeof fetch;
    };
    const says = (status: number, body?: object) => async () => answer(status, body);
    const breaks = async () => { throw new TypeError('Failed to fetch'); };

    const UNKNOWN: [string, () => Promise<unknown>, number][] = [
        ['a plain 500', says(500), 500],
        ['a 500 with a code', says(500, { code: 'INTERNAL_ERROR' }), 500],
        ["a gateway's 502", says(502), 502],
        ["a gateway's 503", says(503), 503],
        ["a gateway's 504", says(504), 504],
        ['a lost connection', breaks, 502],
        ["the Mac app's lost connection to the cloud", says(502, { code: 'ANSWER_LOST' }), 502],
    ];

    it.each(UNKNOWN)('%s: sent once, the person hears that it may have been done, and what is on the page is asked for again', async (_what, lost, status) => {
        serve(lost);
        const response = await fetchWithRetry(url, change);
        await flush();

        expect(tries()).toBe(1);
        expect(response.status).toBe(status);
        expect(await response.json()).toMatchObject({ code: 'ANSWER_LOST', error: 'Something went wrong. This may have been done, so check before you try again.' });
        expect(getHostRefusal()?.code).toBe('ANSWER_LOST');
        expect(refreshed).toHaveBeenCalledTimes(1);
        expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(1);
    });

    it.each([...UNKNOWN, ["the Mac app's engine, which stopped", says(502, { code: 'ENGINE_STOPPED' }), 502] as typeof UNKNOWN[number]])(
        '%s: a change that can be read back is, once: done, its answer is the one that got lost and nobody hears of it', async (_what, lost, status) => {
            const readBack = jest.fn().mockResolvedValue({ version: 5 });
            serve(lost);
            const response = await fetchWithRetry(url, { ...change, readBack });
            await flush();
            expect(tries()).toBe(1);
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ version: 5 });
            expect(getHostRefusal()).toBeNull();
            expect((global.fetch as jest.Mock).mock.calls[0][1]).not.toHaveProperty('readBack');

            for (const untold of [jest.fn().mockResolvedValue(null), jest.fn().mockRejectedValue(new TypeError('Failed to fetch'))]) {
                clearHostRefusal();
                expect((await fetchWithRetry(url, { ...change, readBack: untold })).status).toBe(status);
                await flush();
                expect(untold).toHaveBeenCalledTimes(1);
                expect(getHostRefusal()?.code).toMatch(/ANSWER_LOST|ENGINE_STOPPED/);
            }
            expect(tries()).toBe(3);
        });

    it('a change that was answered is not read back, done or refused', async () => {
        const readBack = jest.fn();
        serve(says(200), says(409, { code: 'VERSION_DRAFT_CHANGED' }));
        expect((await fetchWithRetry(url, { ...change, readBack })).status).toBe(200);
        expect((await fetchWithRetry(url, { ...change, readBack })).status).toBe(409);
        expect(readBack).not.toHaveBeenCalled();
    });

    it.each(UNKNOWN)('%s: a read is asked again as before', async (_what, lost) => {
        serve(lost, says(200));
        expect((await fetchWithRetry(url, { retries: 3, backoff: 1 })).status).toBe(200);
        expect(tries()).toBe(2);
        expect(getHostRefusal()).toBeNull();
    });

    it.each(UNKNOWN)('%s: a change of the list is sent again', async (_what, lost) => {
        serve(lost, says(200));
        expect((await fetchWithRetry(url, { ...change, safeToRepeat: 'pin' })).status).toBe(200);
        expect(tries()).toBe(2);
        expect(getHostRefusal()).toBeNull();
        expect((global.fetch as jest.Mock).mock.calls[0][1]).not.toHaveProperty('safeToRepeat');
    });

    it.each([[503, 'SERVER_BUSY'], [429, 'RATE_LIMITED']])('%i %s came before any work: the change is sent again', async (status, code) => {
        serve(says(status, { code }), says(200));
        expect((await fetchWithRetry(url, change)).status).toBe(200);
        expect(tries()).toBe(2);
    });

    it('the last SERVER_BUSY goes back as the server said it', async () => {
        serve(says(503, { code: 'SERVER_BUSY' }));
        const response = await fetchWithRetry(url, change);
        expect(tries()).toBe(4);
        expect(await response.json()).toEqual({ code: 'SERVER_BUSY' });
        expect(getHostRefusal()).toBeNull();
    });

    it('a change sent again after a busy answer is still sent no more once its answer is lost', async () => {
        serve(says(503, { code: 'SERVER_BUSY' }), breaks);
        expect((await fetchWithRetry(url, change)).status).toBe(502);
        expect(tries()).toBe(2);
        expect(getHostRefusal()?.code).toBe('ANSWER_LOST');
    });

    it.each([
        [428, 'AI_DATA_CONSENT_REQUIRED'],
        [429, 'CONVERSATION_FORK_LIMIT'],
        [503, 'KEY_SEALING_UNAVAILABLE'],
        [502, 'CONNECTOR_UNREACHABLE'],
        [409, 'VERSION_DRAFT_CHANGED'],
    ])("%i %s: the server's own words, at once", async (status, code) => {
        serve(says(status, { code }));
        const response = await fetchWithRetry(url, change);
        expect(tries()).toBe(1);
        expect([response.status, await response.json()]).toEqual([status, { code }]);
        expect(getHostRefusal()).toBeNull();
    });

    it.each<[string, object, string | null]>([
        ['a caller that wants no repeat', { retries: 0 }, 'ANSWER_LOST'],
        ['a deletion', { method: 'DELETE' }, 'ANSWER_LOST'],
        ["a caller with words of its own for all but the outcome", { notice: 'outcome' }, 'ANSWER_LOST'],
        ['a message, whose reply card says it', { notice: false }, null],
        ['a change the page makes by itself', { background: true }, null],
    ])('the notice of a lost answer: %s', async (_what, init, code) => {
        serve(breaks);
        const response = await fetchWithRetry(url, { ...change, ...init });
        await flush();
        expect((await response.json()).code).toBe('ANSWER_LOST');
        expect(getHostRefusal()?.code ?? null).toBe(code);
        expect(refreshed).toHaveBeenCalledTimes(code ? 1 : 0);
    });

    it('a change of the list whose last try is lost in the Mac app is told of too', async () => {
        serve(says(502, { code: 'ANSWER_LOST' }));
        await fetchWithRetry(url, { ...change, safeToRepeat: 'pin' });
        expect(tries()).toBe(4);
        expect(getHostRefusal()?.code).toBe('ANSWER_LOST');
    });

    it('a message whose answer is lost is sent again, the same each time', async () => {
        serve(breaks, says(502, {}), says(200));
        expect((await fetchWithRetry(url, { ...change, safeToRepeat: 'turn', body: '{"generationId":"g1"}' })).status).toBe(200);
        expect((global.fetch as jest.Mock).mock.calls.map(([, init]) => init.body)).toEqual(Array(3).fill('{"generationId":"g1"}'));
        expect(getHostRefusal()).toBeNull();
    });

    it.each<[string, Parameters<typeof serve>[0]]>([['no answer', breaks], ["a gateway's answer", says(502, {})]])(
        'a message with %s at its last try is lost, so the page looks for it', async (_what, ends) => {
            serve(ends);
            const response = await fetchWithRetry(url, { ...change, safeToRepeat: 'turn', notice: false });
            expect(tries()).toBe(4);
            expect((await response.json()).code).toBe('ANSWER_LOST');
        });

    it('with no network the change never left: it is sent again, and fails as a network error', async () => {
        online.mockReturnValue(false);
        serve(breaks);
        await expect(fetchWithRetry(url, { ...change, retries: 1 })).rejects.toThrow('Failed to fetch');
        expect(tries()).toBe(2);
        expect(getHostRefusal()).toBeNull();
    });

    it.each<[string, string, boolean[]]>([
        ['the network went away while it was out', url, [true, false]],
        ['the network came while it was out', url, [false, true]],
        ["the Mac app's own address, which needs no network", 'unbiase-app://app/api/v1/project', [false, false]],
    ])('it may have left when %s', async (_what, address, [before, after]) => {
        online.mockReturnValue(before);
        serve(async () => { online.mockReturnValue(after); throw new TypeError('Failed to fetch'); });
        const response = await fetchWithRetry(address, change);
        expect(tries()).toBe(1);
        expect((await response.json()).code).toBe('ANSWER_LOST');
    });

    it('what is on the page is asked for once the connection is back', async () => {
        serve(async () => { setConnectivity({ internet: false, cloud: false }); throw new TypeError('Failed to fetch'); });
        await fetchWithRetry(url, change);
        await flush();
        expect(refreshed).not.toHaveBeenCalled();
        setConnectivity({ internet: true, cloud: true });
        await flush();
        expect(refreshed).toHaveBeenCalledTimes(1);
    });

    it('a Stop is a Stop, not a lost answer', async () => {
        const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
        serve(async () => { throw abort; });
        await expect(fetchWithRetry(url, change)).rejects.toBe(abort);
        expect(getHostRefusal()).toBeNull();
    });
});
