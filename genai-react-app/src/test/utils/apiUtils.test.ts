import { fetchWithRetry, retryAfterMs } from '../../utils/apiUtils';
import { clearHostRefusal, getHostRefusal } from '../../stores/hostRefusalStore';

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

    it('still retries a 503 that is not a PAYGO refusal', async () => {
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce(coded(503, { error: 'busy', code: 'SOMETHING_ELSE' }))
            .mockResolvedValueOnce({ ok: true, status: 200 });

        const response = await fetchWithRetry('https://api.example.com/data', { retries: 2, backoff: 1 });

        expect(response.status).toBe(200);
        expect(global.fetch).toHaveBeenCalledTimes(2);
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

        const response = await fetchWithRetry('https://api.example.com/data', { retries: 0 });

        expect(response.status).toBe(200);
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(getHostRefusal()).toBeNull();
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
