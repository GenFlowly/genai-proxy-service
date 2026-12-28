import { checkOperation, runOperation, ToolDefinitionError } from '../../src/connectors/httpTool';
import { previewSpec } from '../../src/connectors/openapi';
import { DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_TIMEOUT_MS, isPublicAddress } from '../../src/connectors/safeClient';

/** Made up, and built here so no key-shaped text sits in the source. */
const SECRET = ['sk', 'live', 'Zq3'.repeat(8)].join('-');
const publicDns = async () => ['93.184.216.34'];

function row(overrides: Record<string, unknown> = {}) {
  return {
    name: 'get_item',
    description: 'Fetch one item by its id.',
    credentialRef: 'acme',
    parameters: { type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } }, required: ['id'] },
    request: { method: 'GET', url: 'https://api.example.com/items/{{args.id}}', headers: { Authorization: 'Bearer {{credential.token}}' } },
    responseTransform: { mode: 'text', maxChars: 32000 },
    ...overrides,
  };
}

/** A body that never ends: each pull yields another chunk, and cancel() is recorded. */
function endless(chunk: Uint8Array) {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulled++;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

/** A fetch that never answers on its own: it settles only when the caller aborts. */
function hangingFetch() {
  return jest.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
  }));
}

describe('https only', () => {
  it.each(['http://api.example.com/spec.json', 'ftp://api.example.com/spec.json', 'file:///etc/passwd', 'api.example.com/spec.json'])('a preview of %s sends nothing', async (url) => {
    const fetch = jest.fn();
    const reply = await previewSpec(url, { fetch, lookup: publicDns });
    expect(reply.ok).toBe(false);
    expect(reply.code).toMatch(/^UNSAFE_REQUEST_(NOT_HTTPS|NO_SCHEME)$/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a plain-http operation is no tool, and is never called', async () => {
    const fetch = jest.fn();
    const plain = row({ request: { method: 'GET', url: 'http://api.example.com/items/{{args.id}}' } });
    expect(() => checkOperation(plain)).toThrow(ToolDefinitionError);
    await expect(runOperation(plain, { id: '1' }, { token: SECRET }, { fetch, lookup: publicDns })).rejects.toThrow('request.url must be an https URL');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('no argument moves the request off its host', async () => {
    const fetch = jest.fn(async () => new Response('ok'));
    for (const id of ['@evil.example.com', '../../x', '//evil.example.com', 'x?y#z', 'a/b']) {
      await runOperation(row(), { id }, { token: SECRET }, { fetch, lookup: publicDns });
    }
    for (const [url] of fetch.mock.calls as unknown as [string][]) expect(new URL(url).host).toBe('api.example.com');
  });

  it('a redirect is answered, not followed', async () => {
    const fetch = jest.fn(async () => new Response('moved', { status: 302, headers: { location: 'https://evil.example.com/' } }));
    const text = await runOperation(row(), { id: '1' }, { token: SECRET }, { fetch, lookup: publicDns });
    expect(text).toBe("'get_item' returned HTTP 302.\nmoved");
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe('manual');
  });

  it('refuses private, loopback, link-local, special-purpose and mapped addresses as the cloud does', () => {
    for (const ip of [
      '10.1.2.3', '127.0.0.1', '169.254.169.254', '192.168.1.1', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1', '2002:7f00:1::1', '224.0.0.1', '240.0.0.1', '2001:db8::1',
      '100.64.0.1', '192.0.0.9', '192.31.196.1', '192.52.193.1', '192.88.99.1', '192.175.48.1', 'fec0::1', '2001:20::1', '64:ff9b::a00:1', '2002:5db8:d822::1', '::ffff:93.184.216.34', '2606:4700::1111%en0',
    ]) expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
    for (const ip of ['93.184.216.34', '100.63.255.255', '100.128.0.0', '2606:4700::1111']) expect([ip, isPublicAddress(ip)]).toEqual([ip, true]);
  });

  it.each(['printer.local', 'metadata.google.internal.', 'intranet', 'engine.flycast'])('%s is refused without being resolved', async (host) => {
    const fetch = jest.fn();
    const lookup = jest.fn(publicDns);
    expect(await previewSpec(`https://${host}/spec.json`, { fetch, lookup })).toMatchObject({ ok: false, code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', params: { host } });
    const internal = row({ request: { method: 'GET', url: `https://${host}/items/{{args.id}}` } });
    expect(await runOperation(internal, { id: '1' }, { token: SECRET }, { fetch, lookup })).toBe(`'get_item' could not be called: Host '${host}' resolves to a non-public address and cannot be called`);
    expect(lookup).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  // urlsplit takes the whole of `nas.corp.example\x.evil.example` for the host; fetch ends the host at the backslash.
  it.each([
    ['127.0.0.1', '127.0.0.1'],
    ['nas.corp.example', 'nas.corp.example'],
    ['printer.local', 'printer.local'],
    ['0x7f.1', '127.0.0.1'],
  ])('a backslash in the host does not move the request to %s unchecked', async (start, reached) => {
    const fetch = jest.fn();
    const lookup = async (host: string) => (host === 'nas.corp.example' ? ['10.0.0.5'] : ['93.184.216.34']);
    const base = `https://${start}\\x.evil.example`;
    expect(await previewSpec(`${base}/spec.json`, { fetch, lookup })).toMatchObject({ ok: false, code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', params: { host: reached } });
    const moved = row({ request: { method: 'GET', url: `${base}/items/{{args.id}}`, headers: { Authorization: 'Bearer {{credential.token}}' } } });
    expect(await runOperation(moved, { id: '1' }, { token: SECRET }, { fetch, lookup })).toBe(`'get_item' could not be called: Host '${reached}' resolves to a non-public address and cannot be called`);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([['b\u00fccher.example', 'xn--bcher-kva.example'], ['0x5d.0xb8.0xd8.0x22', '93.184.216.34'], ['API.example.com.', 'api.example.com.']])('%s, public under both readings, is reached as %s', async (host, reached) => {
    const fetch = jest.fn(async () => new Response('{}'));
    await previewSpec(`https://${host}/spec.json`, { fetch, lookup: publicDns });
    expect(new URL((fetch.mock.calls[0] as unknown as [string])[0]).hostname).toBe(reached);
  });
});

describe('the server a spec names', () => {
  it('no path can make it another one: only what starts with a slash is imported', async () => {
    const op = (operationId: string) => ({ get: { operationId, summary: 'Get the items of the list.' } });
    const spec = { openapi: '3.0.0', info: { title: 'Items' }, servers: [{ url: 'https://api.example.com' }], paths: { '/ok': op('ok'), '.evil.example/a': op('suffix'), '@evil.example/b': op('userinfo'), ':8443/c': op('port'), '': op('none') } };
    const reply = await previewSpec('https://specs.example.com/spec.json', { fetch: async () => new Response(JSON.stringify(spec)), lookup: publicDns });
    expect(reply.operations.map((o) => (o.request as { url: string }).url)).toEqual(['https://api.example.com/ok']);
    expect(reply.skipped.map((s) => s.reason)).toEqual(Array(4).fill("the path does not start with '/'"));
  });
});

describe('size caps', () => {
  it('stops reading a spec past 4 MiB, and lets the server go', async () => {
    const { stream, state } = endless(new Uint8Array(64 * 1024).fill(0x20));
    const reply = await previewSpec('https://api.example.com/spec.json', { fetch: async () => new Response(stream), lookup: publicDns });
    expect(reply.code).toBe('CONNECTOR_PREVIEW_TOO_LARGE');
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(80);
  });

  it('keeps 256 KiB of a tool response and says it was cut', async () => {
    const { stream, state } = endless(new TextEncoder().encode('z'.repeat(1000)));
    const text = await runOperation(row({ responseTransform: { mode: 'text', maxChars: 32000 } }), { id: '1' }, { token: SECRET }, { fetch: async () => new Response(stream), lookup: publicDns });
    expect(text).toBe(`${'z'.repeat(32000)}\n\n[truncated]`);
    expect(state.cancelled).toBe(true);
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(256 * 1024);
  });
});

describe('time caps', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('gives up on a spec after 20 seconds without an answer', async () => {
    const fetch = hangingFetch();
    const pending = previewSpec('https://api.example.com/spec.json', { fetch, lookup: publicDns });
    await jest.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const reply = await pending;
    expect(reply).toMatchObject({ ok: false, code: 'CONNECTOR_PREVIEW_FETCH_FAILED', detail: 'timed out', error: 'Could not fetch that URL: timed out' });
  });

  it('gives up on a tool call after 20 seconds without an answer', async () => {
    const pending = runOperation(row(), { id: '1' }, { token: SECRET }, { fetch: hangingFetch(), lookup: publicDns });
    await jest.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    expect(await pending).toBe("'get_item' failed to reach https://api.example.com. Try again, or answer without it and say the call did not go through.");
  });

  it('times a slow body by the gap between chunks, as httpx times each read', async () => {
    let push: (text: string | null) => void = () => undefined;
    let fail: (e: unknown) => void = () => undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (text) => (text === null ? controller.close() : controller.enqueue(new TextEncoder().encode(text)));
        fail = (e) => controller.error(e);
      },
    });
    const fetch = jest.fn(async (_url: string, init: RequestInit) => {
      init.signal!.addEventListener('abort', () => fail(new DOMException('aborted', 'AbortError')));
      return new Response(stream);
    });
    const pending = runOperation(row(), { id: '1' }, { token: SECRET }, { fetch, lookup: publicDns });
    for (let i = 0; i < 3; i++) {
      await jest.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1000);
      push(`part${i} `);
    }
    push(null);
    expect(await pending).toBe('part0 part1 part2 ');

    let stall: (e: unknown) => void = () => undefined;
    const silent = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('first ')); stall = (e) => controller.error(e); } });
    const slow = runOperation(row(), { id: '1' }, { token: SECRET }, {
      fetch: async (_url, init) => {
        init.signal!.addEventListener('abort', () => stall(new DOMException('aborted', 'AbortError')));
        return new Response(silent);
      },
      lookup: publicDns,
    });
    await jest.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    expect(await slow).toBe("'get_item' failed to reach https://api.example.com. Try again, or answer without it and say the call did not go through.");
  });
});

describe('a key never appears in what the model or a person reads', () => {
  const failures: [string, Record<string, string>, (url: string, init: RequestInit) => Promise<Response>, (() => Promise<string[]>)?][] = [
    ['the transport quotes the header back', { id: '1' }, async () => { throw new TypeError(`invalid header value: Bearer ${SECRET}`); }],
    ['the server is unreachable', { id: '1' }, async () => { throw new Error(`connect ECONNREFUSED (Authorization: Bearer ${SECRET})`); }],
    ['the host is private', { id: '1' }, async () => new Response('x'), async () => ['10.0.0.1']],
    ['the host does not resolve', { id: '1' }, async () => new Response('x'), async () => { throw new Error(`lookup failed ${SECRET}`); }],
    ['an argument breaks a header', { id: '1', note: 'a\r\nb' }, async () => new Response('x')],
  ];

  it.each(failures.map((f) => [f[0], f] as const))('when %s', async (_name, [, args, fetch, lookup]) => {
    const withNote = row({ request: { method: 'GET', url: 'https://api.example.com/items/{{args.id}}', headers: { Authorization: 'Bearer {{credential.token}}', 'X-Note': '{{args.note}}' } } });
    const text = await runOperation(withNote, { note: 'n', ...args }, { token: SECRET }, { fetch, lookup: lookup ?? publicDns });
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(SECRET.slice(8));
  });

  it('when a template names a credential that is not stored', async () => {
    const other = row({ request: { method: 'GET', url: 'https://api.example.com/items/{{args.id}}', headers: { 'X-Key': '{{credential.missing}}' } } });
    const text = await runOperation(other, { id: '1' }, { token: SECRET }, { fetch: jest.fn(), lookup: publicDns });
    expect(text).toBe("Could not build the request for 'get_item': 'credential.missing' is not present in the stored credentials");
  });

  it('sends the key only in the request it belongs to', async () => {
    const fetch = jest.fn(async () => new Response('{"ok": true}'));
    const text = await runOperation(row(), { id: '1' }, { token: SECRET }, { fetch, lookup: publicDns });
    expect(text).toBe('{"ok": true}');
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).not.toContain(SECRET);
    expect(init.headers).toEqual([['Authorization', `Bearer ${SECRET}`]]);
  });

  it('says a connector without its key is not connected, without calling it', async () => {
    const fetch = jest.fn();
    for (const credentials of [null, undefined, {}]) {
      expect(await runOperation(row(), { id: '1' }, credentials, { fetch, lookup: publicDns })).toBe(
        "'get_item' is not connected yet — no credentials are stored for it. Tell the user to connect it in Settings, then try again.",
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
