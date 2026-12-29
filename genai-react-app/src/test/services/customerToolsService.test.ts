import {
    deleteCustomerTool,
    deleteToolCredentials,
    dryRunCustomerTool,
    forgetSealingKey,
    DryRunResolvedRequest,
    errorFrom,
    getCustomerTool,
    getToolCredentialStatuses,
    listCustomerTools,
    MASKED_CREDENTIAL,
    maskOutboundRequest,
    parseJsonField,
    referencedArgumentKeys,
    referencesCredential,
    saveCustomerTool,
    storeToolCredentials,
    ToolRequestTemplate,
    UpsertCustomerToolRequest,
    urlOriginIsLiteral,
} from '../../services/customerToolsService';
import { endpoints } from '../../config/endpoints';
import * as apiUtils from '../../utils/apiUtils';
import { webcrypto } from 'crypto';
import { fromBase64, SEALING_ALGORITHM, sealingAad, toBase64 } from '../../utils/credentialSealing';

// jsdom has no WebCrypto; Node's is the same API
if (!globalThis.crypto?.subtle) {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

jest.mock('../../utils/apiUtils', () => ({
    fetchWithRetry: jest.fn(),
}));

const template = (overrides: Partial<ToolRequestTemplate> = {}): ToolRequestTemplate => ({
    method: 'GET',
    url: 'https://api.example.com/v1/items',
    headers: {},
    query: {},
    body: null,
    bodyType: 'json',
    ...overrides,
});

describe('customerToolsService helpers', () => {
    describe('referencedArgumentKeys', () => {
        test('collects keys from url, headers, query and body, deduplicated', () => {
            const keys = referencedArgumentKeys(template({
                url: 'https://api.example.com/{{args.city}}/weather',
                headers: { 'X-Unit': '{{args.unit}}' },
                query: { q: '{{ args.city }}' },
                body: { day: '{{args.day}}' },
            }));
            expect(keys).toEqual(['city', 'unit', 'day']);
        });

        test('a template with no placeholders and no body yields nothing', () => {
            expect(referencedArgumentKeys(template())).toEqual([]);
        });
    });

    describe('referencesCredential', () => {
        test('spots a credential placeholder, spaces allowed', () => {
            expect(referencesCredential('Bearer {{ credential.api_key }}')).toBe(true);
        });

        test('plain values and args placeholders do not count', () => {
            expect(referencesCredential('Bearer fixed-token')).toBe(false);
            expect(referencesCredential('{{args.city}}')).toBe(false);
        });
    });

    describe('urlOriginIsLiteral', () => {
        test('placeholder only in the path is legal', () => {
            expect(urlOriginIsLiteral('https://api.example.com/v1/{{args.id}}')).toBe(true);
        });

        test('placeholder in the host is not', () => {
            expect(urlOriginIsLiteral('https://{{args.host}}/v1')).toBe(false);
        });

        test('a url with no scheme is rejected outright', () => {
            expect(urlOriginIsLiteral('api.example.com/v1')).toBe(false);
        });

        test('a bare origin with no path is judged whole', () => {
            expect(urlOriginIsLiteral('https://api.example.com')).toBe(true);
        });
    });

    describe('maskOutboundRequest', () => {
        const outbound = (overrides: Partial<DryRunResolvedRequest> = {}): DryRunResolvedRequest => ({
            method: 'POST',
            url: 'https://api.example.com/v1/items',
            headers: { Authorization: 'Bearer real-secret', Accept: 'application/json' },
            query: { key: 'real-secret' },
            body: { note: 'hello' },
            ...overrides,
        });

        test('fields whose template pulled a credential are re-rendered masked', () => {
            const masked = maskOutboundRequest(outbound(), template({
                headers: { Authorization: 'Bearer {{credential.api_key}}', Accept: 'application/json' },
                query: { key: '{{credential.api_key}}' },
            }));
            expect(masked.headers.Authorization).toBe(`Bearer ${MASKED_CREDENTIAL}`);
            expect(masked.query.key).toBe(MASKED_CREDENTIAL);
            // Untouched fields come through exactly as resolved.
            expect(masked.headers.Accept).toBe('application/json');
            expect(masked.url).toBe('https://api.example.com/v1/items');
        });

        test('a credential anywhere in the body masks the whole payload', () => {
            const masked = maskOutboundRequest(outbound(), template({
                body: { token: '{{credential.api_key}}', note: 'hello' },
            }));
            expect(masked.body).toEqual({ token: MASKED_CREDENTIAL, note: 'hello' });
        });

        test('a body with no credential passes through as resolved', () => {
            const masked = maskOutboundRequest(outbound(), template({ body: { note: 'hi' } }));
            expect(masked.body).toEqual({ note: 'hello' });
        });

        test('a null resolved body stays null when nothing is masked', () => {
            const masked = maskOutboundRequest(outbound({ body: undefined }), template());
            expect(masked.body).toBeNull();
        });
    });

    describe('parseJsonField', () => {
        test('parses stored JSON', () => {
            expect(parseJsonField('{"mode":"text"}', { mode: 'json' })).toEqual({ mode: 'text' });
        });

        test('falls back on empty and on garbage', () => {
            expect(parseJsonField(null, { mode: 'json' })).toEqual({ mode: 'json' });
            expect(parseJsonField('not json', { mode: 'json' })).toEqual({ mode: 'json' });
        });
    });

    describe('errorFrom', () => {
        test('prefers the ErrorResponse message', async () => {
            const response = { status: 400, statusText: 'Bad Request', text: async () => '{"error":"name is taken"}' };
            await expect(errorFrom(response as unknown as Response, 'Save failed'))
                .resolves.toEqual(new Error('name is taken'));
        });

        test('uses the raw body when it is not an ErrorResponse', async () => {
            const response = { status: 502, statusText: 'Bad Gateway', text: async () => 'upstream exploded' };
            await expect(errorFrom(response as unknown as Response, 'Save failed'))
                .resolves.toEqual(new Error('upstream exploded'));
        });

        test('falls back to the status line when the body cannot be read', async () => {
            const response = { status: 500, statusText: 'Internal Server Error', text: async () => { throw new Error('gone'); } };
            await expect(errorFrom(response as unknown as Response, 'Save failed'))
                .resolves.toEqual(new Error('Save failed: 500 Internal Server Error'));
        });
    });
});

describe('customerToolsService API calls', () => {
    const token = 'mock-bearer-token';
    const fetchMock = apiUtils.fetchWithRetry as jest.Mock;

    const ok = (payload: unknown) => fetchMock.mockResolvedValueOnce({ ok: true, json: async () => payload });
    const fail = (status: number, statusText: string) => fetchMock.mockResolvedValueOnce({
        ok: false, status, statusText, text: async () => '',
    });

    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('listCustomerTools GETs the collection with the bearer token', async () => {
        ok({ tools: [] });
        await expect(listCustomerTools(token)).resolves.toEqual({ tools: [] });
        expect(fetchMock).toHaveBeenCalledWith(endpoints.customerTools, {
            method: 'GET',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        });
    });

    test('listCustomerTools surfaces the server failure', async () => {
        fail(403, 'Forbidden');
        await expect(listCustomerTools(token)).rejects.toThrow('Get tools failed: 403 Forbidden');
    });

    test('getCustomerTool GETs the named tool', async () => {
        ok({ name: 'weather' });
        await expect(getCustomerTool(token, 'weather')).resolves.toEqual({ name: 'weather' });
        expect(fetchMock).toHaveBeenCalledWith(endpoints.customerTool('weather'), expect.objectContaining({ method: 'GET' }));
    });

    test('getCustomerTool surfaces the server failure', async () => {
        fail(404, 'Not Found');
        await expect(getCustomerTool(token, 'missing')).rejects.toThrow('Get tool failed: 404 Not Found');
    });

    test('saveCustomerTool POSTs the definition', async () => {
        const payload = { name: 'weather', status: 'draft' } as unknown as UpsertCustomerToolRequest;
        ok({ name: 'weather', version: 2 });
        await expect(saveCustomerTool(token, payload)).resolves.toEqual({ name: 'weather', version: 2 });
        expect(fetchMock).toHaveBeenCalledWith(endpoints.customerTools, expect.objectContaining({
            method: 'POST',
            body: JSON.stringify(payload),
        }));
    });

    test('saveCustomerTool surfaces the validation message', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: false, status: 400, statusText: 'Bad Request',
            text: async () => '{"error":"web_search is a reserved name"}',
        });
        await expect(saveCustomerTool(token, {} as UpsertCustomerToolRequest))
            .rejects.toThrow('web_search is a reserved name');
    });

    test('deleteCustomerTool DELETEs the named tool and resolves on ok', async () => {
        fetchMock.mockResolvedValueOnce({ ok: true });
        await expect(deleteCustomerTool(token, 'weather')).resolves.toBeUndefined();
        expect(fetchMock).toHaveBeenCalledWith(endpoints.customerTool('weather'), {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
        });
    });

    test('deleteCustomerTool surfaces the server failure', async () => {
        fail(409, 'Conflict');
        await expect(deleteCustomerTool(token, 'weather')).rejects.toThrow('Delete tool failed: 409 Conflict');
    });

    test('dryRunCustomerTool POSTs with retries disabled — a dry run is a real call', async () => {
        ok({ ok: true });
        await expect(dryRunCustomerTool(token, 'weather', { args: { city: 'Lynnwood' } }))
            .resolves.toEqual({ ok: true });
        expect(fetchMock).toHaveBeenCalledWith(endpoints.customerToolDryRun('weather'), expect.objectContaining({
            method: 'POST',
            retries: 0,
            body: JSON.stringify({ args: { city: 'Lynnwood' } }),
        }));
    });

    test('dryRunCustomerTool surfaces the server failure', async () => {
        fail(500, 'Internal Server Error');
        await expect(dryRunCustomerTool(token, 'weather', { args: {} }))
            .rejects.toThrow('Dry run failed: 500 Internal Server Error');
    });

    test('getToolCredentialStatuses returns the statuses with their settings', async () => {
        const statuses = {
            toolCredentialStatuses: [{
                toolType: 'WEB_SEARCH', authType: 'api_key', connected: true,
                settings: { max_searches_per_turn: '7' },
            }],
        };
        ok(statuses);
        await expect(getToolCredentialStatuses(token)).resolves.toEqual(statuses);
        expect(fetchMock).toHaveBeenCalledWith(endpoints.toolCredentials, expect.objectContaining({ method: 'GET' }));
    });

    test('getToolCredentialStatuses surfaces the server failure', async () => {
        fail(401, 'Unauthorized');
        await expect(getToolCredentialStatuses(token)).rejects.toThrow('Get tool credentials failed: 401 Unauthorized');
    });

    test('storeToolCredentials sends a settings-only payload untouched, without asking for the sealing key', async () => {
        const payload = { toolType: 'WEB_SEARCH', authType: 'api_key', settings: { max_searches_per_turn: '3' } };
        ok({ toolCredentialStatus: { toolType: 'WEB_SEARCH', authType: 'api_key', connected: false } });
        await storeToolCredentials(token, payload, 'cust-1');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(endpoints.toolCredentials, expect.objectContaining({
            method: 'POST',
            body: JSON.stringify(payload),
        }));
    });

    test('storeToolCredentials surfaces the validation message', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: false, status: 400, statusText: 'Bad Request',
            text: async () => 'max_searches_per_turn must be an integer between 1 and 20',
        });
        await expect(storeToolCredentials(token, { toolType: 'WEB_SEARCH', authType: 'api_key' }, 'cust-1'))
            .rejects.toThrow('max_searches_per_turn must be an integer between 1 and 20');
    });

    describe('storeToolCredentials sealing', () => {
        const SECRET = 'tvly-not-a-real-key';
        const payload = { toolType: 'WEB_SEARCH', authType: 'api_key', credentials: { api_key: SECRET }, settings: { max_searches_per_turn: '3' } };
        const stored = { toolCredentialStatus: { toolType: 'WEB_SEARCH', authType: 'api_key', connected: true } };

        const keyPair = async () => {
            const pair = await globalThis.crypto.subtle.generateKey(
                { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
                true,
                ['encrypt', 'decrypt']
            );
            const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey('spki', pair.publicKey));
            return { privateKey: pair.privateKey, sealingKey: { keyId: 'key-7', algorithm: SEALING_ALGORITHM, publicKey: toBase64(spki) } };
        };

        const postedBody = () => {
            const call = fetchMock.mock.calls.find(([url, options]) => url === endpoints.toolCredentials && options.method === 'POST');
            return JSON.parse(call[1].body);
        };

        const open = async (sealed: { wrappedKey: string; iv: string; ciphertext: string }, privateKey: CryptoKey) => {
            const subtle = globalThis.crypto.subtle;
            const rawKey = await subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64(sealed.wrappedKey));
            const key = await subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
            const plaintext = await subtle.decrypt(
                { name: 'AES-GCM', iv: fromBase64(sealed.iv), additionalData: sealingAad('cust-1', 'WEB_SEARCH') },
                key,
                fromBase64(sealed.ciphertext)
            );
            return JSON.parse(new TextDecoder().decode(plaintext));
        };

        beforeEach(() => forgetSealingKey());

        test('seals the map to the cloud key, bound to the account and the tool, and never sends it plain', async () => {
            const { privateKey, sealingKey } = await keyPair();
            ok(sealingKey);
            ok(stored);

            await expect(storeToolCredentials(token, payload, 'cust-1')).resolves.toEqual(stored);

            expect(fetchMock).toHaveBeenNthCalledWith(1, endpoints.toolCredentialSealingKey, {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
            });
            const body = postedBody();
            expect(fetchMock.mock.calls[1][1].body).not.toContain(SECRET);
            expect(body.credentials).toBeUndefined();
            expect(body).toEqual({
                toolType: 'WEB_SEARCH',
                authType: 'api_key',
                settings: { max_searches_per_turn: '3' },
                sealed: { v: 1, keyId: 'key-7', wrappedKey: expect.any(String), iv: expect.any(String), ciphertext: expect.any(String) },
            });
            await expect(open(body.sealed, privateKey)).resolves.toEqual({ api_key: SECRET });
        });

        test('the addresses the key is for go with it, as the cloud lists them; its connector is for the Mac app alone (UA-810)', async () => {
            const { sealingKey } = await keyPair();
            ok({ ...sealingKey, takesAddresses: true });
            ok(stored);

            await storeToolCredentials(token, {
                ...payload, addresses: ['https://MCP.example.com/mcp', 'https://mcp.example.com', 'http://nas.local/mcp'], connectorId: 'example',
            }, 'cust-1');

            expect(Object.keys(postedBody()).sort()).toEqual(['addresses', 'authType', 'sealed', 'settings', 'toolType']);
            // One that is none stays as it is: the cloud refuses the key and names it
            expect(postedBody().addresses).toEqual(['https://mcp.example.com', 'http://nas.local/mcp']);
        });

        test('a cloud that takes no addresses is sent none', async () => {
            const { sealingKey } = await keyPair();
            ok(sealingKey);
            ok(stored);

            await storeToolCredentials(token, { ...payload, addresses: ['https://mcp.example.com/mcp'], connectorId: 'example' }, 'cust-1');

            expect(Object.keys(postedBody()).sort()).toEqual(['authType', 'sealed', 'settings', 'toolType']);
        });

        test('asks for the sealing key once per page load', async () => {
            const { sealingKey } = await keyPair();
            ok(sealingKey);
            ok(stored);
            ok(stored);

            await storeToolCredentials(token, payload, 'cust-1');
            await storeToolCredentials(token, payload, 'cust-1');

            expect(fetchMock.mock.calls.filter(([url]) => url === endpoints.toolCredentialSealingKey)).toHaveLength(1);
        });

        test('after a failed save it asks for the key again, in case it was rotated', async () => {
            const { sealingKey } = await keyPair();
            ok(sealingKey);
            fail(400, 'Bad Request');
            ok(sealingKey);
            ok(stored);

            await expect(storeToolCredentials(token, payload, 'cust-1')).rejects.toThrow();
            await storeToolCredentials(token, payload, 'cust-1');

            expect(fetchMock.mock.calls.filter(([url]) => url === endpoints.toolCredentialSealingKey)).toHaveLength(2);
        });

        test('in the Mac app the plain map goes to the Mac app, which seals it itself', async () => {
            ok({ local: true });
            ok(stored);

            const typedFor = { ...payload, addresses: ['https://mcp.example.com/mcp'] };
            await storeToolCredentials(token, typedFor, 'local');

            // With what the Mac app goes by to send the key nowhere else (UA-663)
            expect(postedBody()).toEqual(typedFor);
        });

        test('for a new key of a connector the Mac app settles the addresses itself', async () => {
            ok({ local: true });
            ok(stored);

            await storeToolCredentials(token, { ...payload, addresses: ['https://mcp.example.com'], connectorId: 'example' }, 'local');

            expect(postedBody()).toEqual({ ...payload, connectorId: 'example' });
        });

        test('a cloud without the sealing key route gets nothing, never the plain map', async () => {
            fail(404, 'Not Found');

            await expect(storeToolCredentials(token, payload, 'cust-1')).rejects.toThrow("Keys can't be saved right now. Try again shortly.");

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(fetchMock).toHaveBeenCalledWith(endpoints.toolCredentialSealingKey, expect.objectContaining({ method: 'GET' }));
        });

        test('after a refused key the next save asks for the sealing key again', async () => {
            const { sealingKey } = await keyPair();
            fail(404, 'Not Found');
            await expect(storeToolCredentials(token, payload, 'cust-1')).rejects.toThrow();
            ok(sealingKey);
            ok(stored);

            await storeToolCredentials(token, payload, 'cust-1');

            expect(postedBody()).toHaveProperty('sealed');
            expect(postedBody()).not.toHaveProperty('credentials');
        });

        test('sends nothing when the sealing key cannot be read', async () => {
            fail(500, 'Internal Server Error');

            await expect(storeToolCredentials(token, payload, 'cust-1')).rejects.toThrow('Get sealing key failed: 500 Internal Server Error');

            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        test('sends nothing without the account to bind the key to', async () => {
            const { sealingKey } = await keyPair();
            ok(sealingKey);

            await expect(storeToolCredentials(token, payload, null)).rejects.toThrow();

            expect(fetchMock).toHaveBeenCalledTimes(1);
        });
    });

    test('deleteToolCredentials DELETEs the tool type and resolves on ok', async () => {
        fetchMock.mockResolvedValueOnce({ ok: true });
        await expect(deleteToolCredentials(token, 'WEB_SEARCH')).resolves.toBeUndefined();
        expect(fetchMock).toHaveBeenCalledWith(endpoints.toolCredential('WEB_SEARCH'), {
            method: 'DELETE',
            safeToRepeat: 'provider-key',
            changes: expect.anything(),
            headers: { Authorization: `Bearer ${token}` },
        });
    });

    test('deleteToolCredentials surfaces the server failure', async () => {
        fail(404, 'Not Found');
        await expect(deleteToolCredentials(token, 'WEB_SEARCH')).rejects.toThrow('Delete tool credentials failed: 404 Not Found');
    });
});
