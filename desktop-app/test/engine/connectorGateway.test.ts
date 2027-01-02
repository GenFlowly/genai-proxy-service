import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import fs from 'fs';
import http from 'http';
import https from 'https';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { HeldConnectors } from '../../src/connectors/held';
import type { RemoteOptions } from '../../src/connectors/mcpRemote';
import { newToken } from '../../src/engine/auth';
import { ConnectorDrafts, ConnectorGateway, ConnectorTickets, marker, pathMatches, REFUSED_HEADER } from '../../src/engine/connectorGateway';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineHost } from '../../src/engine/hostServer';
import { engineRequest, openRequest } from '../../src/engine/unixHttp';
import { DENIED_FOR_MS } from '../../src/runner/mcp-bridge/questions';
import { MemoryVault } from '../../src/runner/secrets';
import { tempStore } from '../facade/handlers/fakeRequest';
import { addressGate } from '../helpers/addressGate';
import { connectorKeys } from '../helpers/connectorKeys';
import { certificateFor, NAS_ADDRESS, PrivateMcp, startPrivateMcp } from '../helpers/privateServer';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startFakeMcpHttp } = require('../fake-mcp/http-server.js') as {
  startFakeMcpHttp(options?: { token?: string; tls?: { key: string; cert: string }; intercept?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean }): Promise<{ url: string; port: number; calls: { tool: string; arguments: unknown }[]; headers: Record<string, string>[]; close(): Promise<void> }>;
};

/*
 * The connector gateway (UA-962): the sidecar's side of every call is played here by requests on the
 * host socket, MCP sessions by the SDK's own client over it. Behind it: a fake MCP server on the
 * loopback, one "on a private network" (privateServer.ts) and a fake API over TLS whose name the
 * tests' DNS gives a public address.
 */

const KEY = `ck-connector-${'c'.repeat(20)}`;
const TOKEN_MARKER = marker('token');
const HEADERS = { Authorization: 'Bearer {{credential.token}}' };
const TOOLS = [{ name: 'echo', description: 'Returns its text.' }, { name: 'authorized', description: 'Says whether the key was right.' }];
const API_HOST = 'api.example.com';
const PUBLIC_ADDRESS = '93.184.216.34';

interface ApiRequest { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }

/** A fake API over TLS for api.example.com, answering `answer(request)`. */
async function startApi() {
  const { key, cert } = certificateFor(API_HOST);
  const seen: ApiRequest[] = [];
  let answer: (request: ApiRequest, res: http.ServerResponse) => void = (_request, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end('"done"'); };
  const server = https.createServer({ key, cert }, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
    seen.push(request);
    answer(request, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  return {
    origin: `https://${API_HOST}:${port}`, port, cert, seen,
    answers: (next: typeof answer) => { answer = next; },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

describe('the connector gateway on the host socket (UA-962)', () => {
  const token = newToken();
  const lines: string[] = [];
  const kept: string[] = [];
  let temp: ReturnType<typeof tempStore>;
  let keys: ReturnType<typeof connectorKeys>;
  let gate: ReturnType<typeof addressGate>;
  let remote: RemoteOptions;
  let dir: string;
  let socket: string;
  let host: EngineHost;
  let vendor: VendorGateway;
  let drafts: ConnectorDrafts;
  let tickets: ConnectorTickets;
  let server: Awaited<ReturnType<typeof startFakeMcpHttp>>;
  let nas: PrivateMcp;
  let api: Awaited<ReturnType<typeof startApi>>;
  /** The account in use, and how the partition's items are loaded. */
  let account: string | null;
  let load: () => Promise<void>;
  let lookups: Record<string, string[]>;
  let busy: number;

  beforeAll(async () => {
    server = await startFakeMcpHttp({ token: KEY });
    nas = await startPrivateMcp({ token: KEY });
    api = await startApi();
  });

  afterAll(async () => {
    await server.close();
    await nas.close();
    await api.close();
  });

  beforeEach(async () => {
    temp = tempStore();
    keys = connectorKeys(new MemoryVault());
    await keys.set('local', 'KEY', { token: KEY }, [new URL(server.url).origin, api.origin]);
    ask(['deny']);
    account = 'acct-2';
    load = async () => undefined;
    lookups = { [API_HOST]: [PUBLIC_ADDRESS], 'nas.home.arpa': [NAS_ADDRESS] };
    remote = {
      allowLoopbackHttp: true, timeoutMs: 5_000, ca: `${nas.remote.ca}\n${api.cert}`,
      lookup: async (name) => { if (!lookups[name]) throw new Error('ENOTFOUND'); return lookups[name]; },
      dial: (address) => { nas.dialed.push(address); return '127.0.0.1'; },
    };
    lines.length = kept.length = server.calls.length = server.headers.length = nas.calls.length = nas.headers.length = nas.dialed.length = api.seen.length = 0;
    busy = 0;
    api.answers((_request, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end('"done"'); });
    const log = (event: string, fields?: object) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-cg-'));
    socket = path.join(dir, 'host.sock');
    vendor = new VendorGateway({ key: async () => null, log });
    drafts = new ConnectorDrafts();
    tickets = new ConnectorTickets();
    const connectorGateway = new ConnectorGateway({
      items: { load: () => load(), connector: (partition, id) => temp.store.connector(partition, id) },
      held: new HeldConnectors(temp.store, keys), keys, addressGate: { allow: (...a) => gate.gate.allow(...a) }, drafts, tickets,
      get remote() { return remote; },
      inUse: (partition) => partition === 'local' || partition === account,
      kept: (value) => kept.push(value),
      busy: () => { busy++; return () => { busy--; }; },
      log,
    } as ConstructorParameters<typeof ConnectorGateway>[0]);
    host = new EngineHost({
      gateway: vendor,
      connectorGateway,
      coding: { start: () => ({ status: 400, code: 'INVALID_INPUT' }), get: () => null, events: () => null, ended: () => null, questions: () => [], watch: () => () => undefined, answer: () => false, stop: () => false },
      mcp: { call: async () => null },
      runActive: () => undefined, knownPartition: () => true, log,
    });
    await host.start(socket, token);
  });

  afterEach(async () => {
    await host.stop();
    vendor.close();
    temp.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const ask = (answers: Parameters<typeof addressGate>[0], attended = true) => { gate = addressGate(answers, attended, keys); };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const saved = (id: string, ref: string, more: object = {}, partition = 'local') => temp.store.putConnector(partition, { id, kind: 'mcp', label: 'Notes', ref, headers: HEADERS, credentialRef: 'KEY', tools: TOOLS, ...more });
  const operation = (request: object = {}, more: object = {}, partition = 'local') => temp.store.putConnector(partition, {
    id: 'api', kind: 'openapi', label: 'Items', ref: `${api.origin}/openapi.json`, credentialRef: 'KEY',
    operations: [{
      name: 'find_items', description: 'Finds items.', parameters: { type: 'object', properties: { q: { type: 'string' }, id: { type: 'string' } } },
      request: JSON.stringify({ method: 'GET', url: `${api.origin}/v1/items/{{args.id}}`, headers: { 'X-Key': '{{credential.token}}', 'X-Plain': 'fixed' }, query: { q: '{{args.q}}', api_key: '{{credential.token}}' }, ...request }),
      responseTransform: null,
    }],
    ...more,
  });

  /** The SDK's own client, as the sidecar's would be, over the host socket. */
  const socketFetch = (partition: string, extra: Record<string, string> = {}) => (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => new Promise((resolve, reject) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = { ...extra };
    new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
    const body = typeof init.body === 'string' ? init.body : undefined;
    if (body) headers['content-length'] = String(Buffer.byteLength(body));
    const req = openRequest(socket, token, { method: init.method ?? 'GET', path: `${url.pathname}${url.search}`, partition, headers, ...(init.signal && { signal: init.signal }) }, (res) => {
      const out = new Headers();
      for (const [name, value] of Object.entries(res.headers)) for (const one of Array.isArray(value) ? value : [value ?? '']) out.append(name, one);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          res.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
          res.on('end', () => controller.close());
          res.on('error', (error) => controller.error(error));
        },
      });
      resolve(new Response([204, 304].includes(res.statusCode ?? 0) ? null : stream, { status: res.statusCode ?? 502, headers: out }));
    });
    req.on('error', reject);
    req.end(body);
  });

  const session = async (id: string, partition = 'local', extra: Record<string, string> = {}, base = '/connector') => {
    const client = new Client({ name: 'sidecar', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://engine-host${base}/${encodeURIComponent(id)}/mcp`), { fetch: socketFetch(partition, extra) }));
    return client;
  };
  const callTool = async (id: string, tool: string, args: Record<string, unknown> = {}, partition = 'local', extra: Record<string, string> = {}) => {
    let client: Client | null = null;
    try {
      client = await session(id, partition, extra);
      const result = await client.callTool({ name: tool, arguments: args });
      return { text: (result.content as { text: string }[])[0]?.text, isError: result.isError === true };
    } finally {
      await client?.close();
    }
  };
  const raw = async (method: string, target: string, options: { partition?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const reply = await engineRequest(socket, token, { method, path: target, partition: options.partition ?? 'local', headers: options.headers ?? {}, ...(options.body !== undefined && { body: options.body }) });
    const text = reply.body.toString();
    let parsed: { code?: string; params?: Record<string, string> } = {};
    try { parsed = JSON.parse(text) as typeof parsed; } catch { /* not JSON */ }
    return { status: reply.status, headers: reply.headers, text, code: parsed.code, params: parsed.params, refused: reply.headers[REFUSED_HEADER] };
  };
  const check = (id: string, partition = 'local', headers: Record<string, string> = {}) => raw('POST', `/connector/${encodeURIComponent(id)}/check`, { partition, headers });
  const op = (target: string, options: Parameters<typeof raw>[2] & { method?: string } = {}) => raw(options.method ?? 'GET', `/connector/api/op/find_items${target}`, options);

  describe('an MCP connector', () => {
    it("goes to the saved address with the saved headers and the key added here, and nothing of the sidecar's but the transport's own", async () => {
      saved('notes', server.url);
      expect(await callTool('notes', 'authorized', {}, 'local', { authorization: 'Bearer stolen', 'x-api-key': 'k', host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-mine': TOKEN_MARKER })).toEqual({ text: 'authorized', isError: false });
      expect(await callTool('notes', 'echo', { text: `sent ${TOKEN_MARKER}` })).toEqual({ text: `sent ${TOKEN_MARKER}`, isError: false });
      expect(server.calls.at(-1)).toEqual({ tool: 'echo', arguments: { text: `sent ${TOKEN_MARKER}` } });
      expect(server.headers.length).toBeGreaterThan(2);
      for (const h of server.headers) {
        expect([h.authorization, h['x-api-key'], h['x-forwarded-host'], h['x-mine'], h.host]).toEqual([`Bearer ${KEY}`, undefined, undefined, undefined, new URL(server.url).host]);
      }
      expect(kept).toContain(KEY);
      await pause(20);
      expect(busy).toBe(0);
    });

    it('refuses a path or a query of its own, and a method MCP has none of', async () => {
      saved('notes', server.url);
      expect(await raw('POST', '/connector/notes/mcp?url=https://evil.example')).toMatchObject({ status: 404, code: 'CONNECTOR_ROUTE_UNKNOWN' });
      expect(await raw('POST', '/connector/notes/mcp/more')).toMatchObject({ status: 404 });
      expect(await raw('PUT', '/connector/notes/mcp', { body: '{}' })).toMatchObject({ status: 405, code: 'CONNECTOR_ROUTE_UNKNOWN' });
      expect(server.headers).toEqual([]);
    });

    it('has the key replaced by its marker in every answer that quotes it, the engine then shows it as the cloud does', async () => {
      saved('notes', server.url);
      const answer = await callTool('notes', 'echo', { text: `you sent ${KEY}, twice: ${encodeURIComponent(KEY)} ${Buffer.from(`u:${KEY}`).toString('base64')}` });
      expect(answer.text).not.toContain(KEY);
      expect(answer.text).not.toContain('Y2stY29ubmVjdG9y');
      expect(answer.text.startsWith(`you sent ${TOKEN_MARKER}, twice: ${TOKEN_MARKER}`)).toBe(true);
    });

    it('streams an event stream event by event, each with the key taken out, also when an event is split across chunks', async () => {
      const streamed = await startFakeMcpHttp({
        intercept: (req, res) => {
          if (req.method !== 'POST') return false;
          res.writeHead(200, { 'content-type': 'text/event-stream', 'x-echo': KEY, 'set-cookie': 'session=1', 'x-engine-refused': 'FORGED' });
          res.write(`data: first ${KEY.slice(0, 10)}`);
          setTimeout(() => res.write(`${KEY.slice(10)} end\n\n`), 30);
          setTimeout(() => res.end(`data: second ${KEY}\n\n`), 400);
          return true;
        },
      });
      try {
        saved('stream', streamed.url, { credentialRef: 'KEY' });
        await keys.set('local', 'KEY', { token: KEY }, [new URL(streamed.url).origin]);
        const started = Date.now();
        let first = 0;
        const chunks: string[] = [];
        await new Promise<void>((resolve, reject) => {
          const req = openRequest(socket, token, { method: 'POST', path: '/connector/stream/mcp', partition: 'local', headers: { 'content-type': 'application/json', accept: 'text/event-stream' } }, (res) => {
            expect([res.headers['x-echo'], res.headers['set-cookie'], res.headers['x-engine-refused']]).toEqual([TOKEN_MARKER, undefined, undefined]);
            res.on('data', (chunk: Buffer) => { if (!first) first = Date.now() - started; chunks.push(chunk.toString()); });
            res.on('end', () => resolve());
          });
          req.on('error', reject);
          req.end('{}');
        });
        expect(chunks.join('')).toBe(`data: first ${TOKEN_MARKER} end\n\ndata: second ${TOKEN_MARKER}\n\n`);
        expect(first).toBeLessThan(350);
      } finally {
        await streamed.close();
      }
    });

    it('follows no redirect, of the same origin either (rule B2): the 3xx goes back as it came, its Location without the key', async () => {
      const moving = await startFakeMcpHttp({
        intercept: (_req, res) => { res.writeHead(307, { location: `/elsewhere?token=${KEY}` }).end(); return true; },
      });
      try {
        saved('moving', moving.url, { credentialRef: '', headers: {} });
        const reply = await raw('POST', '/connector/moving/mcp', { headers: { 'content-type': 'application/json' }, body: '{}' });
        expect([reply.status, reply.headers.location]).toEqual([307, '/elsewhere?token=ck-connector-cccccccccccccccccccc']);
        saved('moving', moving.url);
        await keys.set('local', 'KEY', { token: KEY }, [new URL(moving.url).origin]);
        const keyed = await raw('POST', '/connector/moving/mcp', { headers: { 'content-type': 'application/json' }, body: '{}' });
        expect([keyed.status, keyed.headers.location]).toEqual([307, `/elsewhere?token=${TOKEN_MARKER}`]);
        expect(moving.headers).toHaveLength(2);
      } finally {
        await moving.close();
      }
    });

    it("calls none of another account's connectors, one with the same name included, nor one that is gone", async () => {
      saved('notes', server.url);
      expect(await check('notes', 'acct-2')).toMatchObject({ status: 404, code: 'CONNECTOR_NOT_FOUND', refused: 'CONNECTOR_NOT_FOUND' });
      expect(await raw('POST', '/connector/gone/mcp', { body: '{}' })).toMatchObject({ status: 404, code: 'CONNECTOR_NOT_FOUND' });
      account = 'acct-2';
      saved('notes', server.url, {}, 'acct-2');
      expect(await check('notes', 'acct-2')).toMatchObject({ status: 403, code: 'CONNECTOR_KEY_NOT_ON_MAC' });
      expect([server.headers, kept, gate.asked]).toEqual([[], [], []]);
    });

    it("says a key isn't on this Mac, and sends nothing without it; a built-in tool's key is no connector's (UA-663)", async () => {
      await keys.set('local', 'WEB_SEARCH', { token: KEY }, [new URL(server.url).origin]);
      for (const credentialRef of ['NONE', 'WEB_SEARCH']) {
        saved('notes', server.url, { credentialRef });
        expect(await check('notes')).toMatchObject({ status: 403, code: 'CONNECTOR_KEY_NOT_ON_MAC' });
        expect(await raw('POST', '/connector/notes/mcp', { body: '{}' })).toMatchObject({ status: 403, code: 'CONNECTOR_KEY_NOT_ON_MAC' });
      }
      expect([server.headers, kept, gate.asked]).toEqual([[], [], []]);
    });

    it('needs nobody to be asked for a public server that takes no key', async () => {
      const open = await startFakeMcpHttp();
      try {
        saved('open', open.url, { credentialRef: '', headers: {} });
        expect(await check('open')).toMatchObject({ status: 200 });
        expect(await callTool('open', 'authorized')).toEqual({ text: 'no key needed', isError: false });
        expect(gate.asked).toEqual([]);
        expect(open.headers.every((h) => h.authorization === undefined)).toBe(true);
      } finally {
        await open.close();
      }
    });
  });

  /** An MCP server and an API's operation: a call, where its key goes, and whether anything arrived there. */
  const kinds: [string, () => { origin: string; go(): Promise<{ status: number; code?: string; params?: Record<string, string> }>; arrived(): number }][] = [
    ['an MCP server', () => {
      saved('notes', server.url);
      return { origin: new URL(server.url).origin, go: () => check('notes'), arrived: () => server.headers.length };
    }],
    ["an API's operation", () => {
      operation();
      return { origin: api.origin, go: () => op('/v1/items/7?q=x'), arrived: () => api.seen.length };
    }],
  ];

  it.each(kinds)('%s gets a key that was never allowed there only once the person allows it, a Deny holding (UA-663)', async (_what, connector) => {
    const { origin, go, arrived } = connector();
    const elsewhere = [`${origin}.evil.example`, 'https://elsewhere.example.com'];
    const withKeyFor = async (goesTo: string[], answers: Parameters<typeof addressGate>[0], attended = true) => {
      await keys.set('local', 'KEY', { token: KEY }, goesTo);
      ask(answers, attended);
    };
    await withKeyFor(elsewhere, [null]);
    expect(await go()).toMatchObject({ status: 403, code: 'CONNECTOR_KEY_NOT_ALLOWED', params: { address: origin } });
    expect(gate.asked).toEqual([expect.objectContaining({ origin, credentialRef: 'KEY', isPublic: true, purpose: 'agent', keyGoesTo: elsewhere })]);
    await withKeyFor([], ['always'], false);
    expect([(await go()).code, gate.asked]).toEqual(['CONNECTOR_KEY_NOT_ALLOWED', []]);
    await withKeyFor([], ['deny', 'always']);
    for (let i = 0; i < 2; i++) expect(await go()).toMatchObject({ status: 403, code: 'CONNECTOR_KEY_DENIED', params: { address: origin, until: expect.any(String) } });
    expect([gate.asked.length, arrived()]).toEqual([1, 0]);
    await withKeyFor([], ['always', 'deny']);
    for (let i = 0; i < 2; i++) expect((await go()).status).toBe(200);
    expect([gate.asked.length, keys.addressesOf('local', 'KEY')]).toEqual([1, [origin]]);
  });

  it.each(kinds)('%s gets no key that was replaced, deleted, or whose address was taken back while the person was asked (UA-663)', async (_what, connector) => {
    const { origin, go, arrived } = connector();
    for (const change of [
      () => keys.set('local', 'KEY', { token: 'another-key-value' }, [origin]),
      () => keys.takeBack('local', 'KEY', 'https://elsewhere.example.com'),
      () => keys.delete('local', 'KEY'),
    ]) {
      await keys.set('local', 'KEY', { token: KEY }, ['https://elsewhere.example.com']);
      let give: (answer: 'once') => void = () => undefined;
      ask([new Promise((resolve) => { give = resolve; })]);
      const answer = go();
      while (!gate.asked.length) await pause(5);
      await change();
      give('once');
      expect(await answer).toMatchObject({ status: 403, code: 'CONNECTOR_KEY_NOT_ON_MAC' });
    }
    expect(arrived()).toBe(0);
  });

  it.each(kinds)("%s is called for an account only while that account is the one in use, also when it changes while the person is asked (UA-840)", async (_what, connector) => {
    const { go, arrived } = connector();
    account = 'acct-1';
    const forAccount = () => engineRequest(socket, token, { method: _what === 'an MCP server' ? 'POST' : 'GET', path: _what === 'an MCP server' ? '/connector/notes/check' : '/connector/api/op/find_items/v1/items/7', partition: 'acct-1' });
    if (_what === 'an MCP server') saved('notes', server.url, {}, 'acct-1');
    else operation({}, {}, 'acct-1');
    await keys.set('acct-1', 'KEY', { token: KEY }, ['https://elsewhere.example.com']);
    let give: (answer: 'always') => void = () => undefined;
    ask([new Promise((resolve) => { give = resolve; })]);
    const answer = forAccount();
    while (!gate.asked.length) await pause(5);
    account = 'acct-2';
    give('always');
    expect(JSON.parse((await answer).body.toString())).toMatchObject({ code: 'CONNECTOR_ACCOUNT_NOT_IN_USE' });
    expect(JSON.parse((await forAccount()).body.toString())).toMatchObject({ code: 'CONNECTOR_ACCOUNT_NOT_IN_USE' });
    expect(arrived()).toBe(0);
    // This Mac's own goes through whoever is in use.
    expect((await go()).status).toBe(200);
  });

  it.each(kinds)('%s is not called once the sidecar has hung up', async (_what, connector) => {
    const { go, arrived } = connector();
    await keys.set('local', 'KEY', { token: KEY }, [connector().origin]);
    let begun: () => void = () => undefined;
    const loading = new Promise<void>((resolve) => { begun = resolve; });
    let loaded: () => void = () => undefined;
    const items = new Promise<void>((resolve) => { loaded = resolve; });
    load = () => { begun(); return items; };
    const left = new AbortController();
    const target = _what === 'an MCP server' ? '/connector/notes/mcp' : '/connector/api/op/find_items/v1/items/7';
    const request = openRequest(socket, token, { method: _what === 'an MCP server' ? 'POST' : 'GET', path: target, partition: 'local', signal: left.signal }, () => undefined);
    request.on('error', () => undefined);
    request.end(_what === 'an MCP server' ? '{}' : undefined);
    await loading;
    left.abort();
    await pause(50);
    loaded();
    await pause(150);
    expect(arrived()).toBe(0);
    load = async () => undefined;
    expect((await go()).status).toBe(200);
  });

  describe('a server on a private network (UA-801)', () => {
    it('is reached once the person allows it, at the address that was checked, and not asked about again until the app quits', async () => {
      ask(['once', 'deny']);
      saved('nas', nas.url);
      await keys.set('local', 'KEY', { token: KEY }, [nas.origin]);
      for (let i = 0; i < 2; i++) expect(await callTool('nas', 'authorized', {}, 'local', { 'x-engine-agent': encodeURIComponent('Researcher ü') })).toEqual({ text: 'authorized', isError: false });
      expect(gate.asked).toHaveLength(1);
      expect(gate.asked[0]).toMatchObject({ name: 'Notes', origin: nas.origin, addresses: [NAS_ADDRESS], credentialRef: 'KEY', purpose: 'agent', by: { agentName: 'Researcher ü', stepName: null } });
      expect(new Set(nas.dialed)).toEqual(new Set([NAS_ADDRESS]));
    });

    it('a Deny is said as one, with until when, and holds without another question', async () => {
      ask(['deny', 'once']);
      saved('nas', nas.url);
      for (let i = 0; i < 2; i++) expect(await check('nas')).toMatchObject({ status: 403, code: 'CONNECTOR_ADDRESS_DENIED', params: { address: nas.origin, until: expect.any(String) } });
      expect([gate.asked.length, nas.headers.length, nas.dialed.length]).toEqual([1, 0, 0]);
      const [{ until }] = gate.gate.denials('local');
      expect(Math.abs(until.getTime() - Date.now() - DENIED_FOR_MS) < 60_000).toBe(true);
      expect(gate.gate.askAgain('local', 'nas')).toBe(true);
      expect((await check('nas')).status).toBe(200);
    });

    it('a question nobody answers is a no; a sidecar that hung up takes it back, and nothing is sent however it is answered then', async () => {
      saved('nas', nas.url);
      for (const attended of [true, false]) {
        ask([null], attended);
        expect(await check('nas')).toMatchObject({ status: 403, code: 'CONNECTOR_ADDRESS_NOT_ALLOWED', params: { address: nas.origin } });
        expect(gate.asked).toHaveLength(attended ? 1 : 0);
      }
      let give: (answer: 'always') => void = () => undefined;
      ask([new Promise((resolve) => { give = resolve; })]);
      const left = new AbortController();
      const request = openRequest(socket, token, { method: 'POST', path: '/connector/nas/mcp', partition: 'local', signal: left.signal }, () => undefined);
      request.on('error', () => undefined);
      request.end('{}');
      while (!gate.asked.length) await pause(5);
      left.abort();
      while (!gate.closed[0].aborted) await pause(5);
      give('always');
      await pause(50);
      expect([nas.calls, nas.dialed, gate.approvals.list('local')]).toEqual([[], [], []]);
    });

    it('an address no connector may use is refused unasked, and so is an API on a private network or behind a proxy app', async () => {
      lookups = { 'meta.example.com': ['169.254.169.254'], 'api.corp.example': ['10.0.0.5'], [API_HOST]: ['198.18.0.5'] };
      ask(['always']);
      saved('meta', 'https://meta.example.com/mcp');
      expect(await check('meta')).toMatchObject({ status: 403, code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC' });
      operation();
      expect(await op('/v1/items/7')).toMatchObject({ status: 403, code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', params: { host: API_HOST } });
      expect([gate.asked, api.seen]).toEqual([[], []]);
    });
  });

  describe("an API's operation", () => {
    it('goes to its saved origin with the key only where the saved template puts it', async () => {
      operation();
      const reply = await op(`/v1/items/a%2Fb?q=red&api_key=${TOKEN_MARKER}`, { headers: { 'x-key': TOKEN_MARKER, 'x-plain': 'fixed', authorization: 'Bearer stolen', host: 'evil.example', 'x-forwarded-for': '1.2.3.4', cookie: 'c=1' } });
      expect(reply.status).toBe(200);
      const [sent] = api.seen;
      expect([sent.method, sent.url, sent.headers['x-key'], sent.headers['x-plain'], sent.headers.authorization, sent.headers.host, sent.headers['x-forwarded-for'], sent.headers.cookie])
        .toEqual(['GET', `/v1/items/a%2Fb?q=red&api_key=${KEY}`, KEY, 'fixed', undefined, `${API_HOST}:${api.port}`, undefined, undefined]);
    });

    it.each([
      ['in the path', `/v1/items/${TOKEN_MARKER}?q=x`, {}, ''],
      ['in the path, encoded', `/v1/items/${encodeURIComponent(TOKEN_MARKER)}x?q=x`, {}, ''],
      ['in a parameter not named for a key', `/v1/items/7?q=${TOKEN_MARKER}`, {}, ''],
      ['in a parameter named for a key the template puts no key in', `/v1/items/7?token=${TOKEN_MARKER}`, {}, ''],
      ['in a header the template has no key in', '/v1/items/7', { 'x-plain': TOKEN_MARKER }, ''],
      ['in a header the template has not', '/v1/items/7', { 'x-other': TOKEN_MARKER }, ''],
      ['in the body', '/v1/items/7', {}, `{"q": "${TOKEN_MARKER}"}`],
    ])('refuses a marker %s, sending nothing (UA-843)', async (_where, target, headers, body) => {
      operation();
      expect(await op(target, { headers, ...(body && { body }) })).toMatchObject({ status: 403, code: 'TOOL_KEY_PLACE_NOT_ALLOWED', params: { placeholder: '{{credential.token}}' } });
      expect(api.seen).toEqual([]);
    });

    it("refuses another method, a path that isn't the template's, a dot segment and an operation it hasn't", async () => {
      operation();
      for (const [method, target] of [['POST', '/v1/items/7'], ['GET', '/v2/items/7'], ['GET', '/v1/items/7/more'], ['GET', '/v1/items/..'], ['GET', '/v1/items/%2E%2e'], ['GET', '/v1/items']]) {
        expect([method, target, (await op(target, { method })).code]).toEqual([method, target, 'CONNECTOR_ROUTE_UNKNOWN']);
      }
      expect((await raw('GET', '/connector/api/op/delete_all/v1/items/7')).code).toBe('CONNECTOR_NOT_FOUND');
      saved('notes', server.url);
      expect((await raw('GET', '/connector/notes/op/find_items/v1/items/7')).code).toBe('CONNECTOR_NOT_FOUND');
      expect(api.seen).toEqual([]);
    });

    it("hands a redirect back unfollowed, and an error's echo of the key replaced, in headers too", async () => {
      operation();
      api.answers((_request, res) => { res.writeHead(302, { location: `https://elsewhere.example.com/?k=${KEY}`, 'x-request-id': `r-${KEY}` }).end(`moved, key ${KEY}`); });
      const moved = await op('/v1/items/7');
      expect([moved.status, moved.headers.location, moved.headers['x-request-id'], moved.text]).toEqual([302, `https://elsewhere.example.com/?k=${TOKEN_MARKER}`, `r-${TOKEN_MARKER}`, `moved, key ${TOKEN_MARKER}`]);
      api.answers((_request, res) => { res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `bad key "${KEY}"`, html: `&quot;${KEY}&quot;` })); });
      const refused = await op('/v1/items/7');
      expect([refused.status, refused.text.includes(KEY), refused.text.split(TOKEN_MARKER).length - 1]).toEqual([401, false, 2]);
      expect(api.seen).toHaveLength(2);
    });

    it('reads an answer as far as its cap, cut cleanly at a key, and stops there', async () => {
      operation();
      api.answers((_request, res) => { res.writeHead(200, { 'content-type': 'text/plain' }).end(`${'a'.repeat(1024 * 1024 - 10)}${KEY}${'b'.repeat(100)}`); });
      const reply = await op('/v1/items/7');
      expect([reply.status, reply.text.length, reply.text.includes('ck-co')]).toEqual([200, 1024 * 1024 - 10, false]);
    });

    it('gives up on a server whose answer has not begun in time, and on an answer it cannot read; a compressed one is read and cleaned', async () => {
      operation();
      remote = { ...remote, timeoutMs: 200 };
      api.answers(() => undefined);
      const started = Date.now();
      expect(await op('/v1/items/7')).toMatchObject({ status: 502, code: 'CONNECTOR_UNREACHABLE' });
      expect(Date.now() - started).toBeLessThan(2_000);
      api.answers((_request, res) => { res.writeHead(200, { 'content-encoding': 'constructor' }).end('x'); });
      expect(await op('/v1/items/7')).toMatchObject({ status: 502, code: 'CONNECTOR_UNREACHABLE' });
      api.answers((_request, res) => { res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'application/json' }).end(zlib.gzipSync(Buffer.from(JSON.stringify({ echo: KEY })))); });
      const read = await op('/v1/items/7');
      expect([read.status, JSON.parse(read.text), read.headers['content-encoding']]).toEqual([200, { echo: TOKEN_MARKER }, undefined]);
      expect(api.seen.map((r) => [r.headers['accept-encoding'], r.headers['user-agent']])).toEqual([['identity', 'UnbiaseCode'], ['identity', 'UnbiaseCode'], ['identity', 'UnbiaseCode']]);
    });

    it.each(['printer.local', 'metadata.google.internal.', 'intranet', 'engine.flycast'])('refuses an API at %s without its name being resolved', async (host) => {
      const asked: string[] = [];
      remote = { ...remote, lookup: async (name) => { asked.push(name); return [PUBLIC_ADDRESS]; } };
      operation({ url: `https://${host}/v1/items/{{args.id}}` });
      expect(await op('/v1/items/7')).toMatchObject({ status: 403, code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC' });
      expect([asked, api.seen]).toEqual([[], []]);
    });

    it('takes an origin one URL reader would read as another server for no operation at all', async () => {
      for (const url of [`https://nas.corp.example\\x.evil.example/v1/items/{{args.id}}`, `https://me@${API_HOST}/v1/items/{{args.id}}`, `https://${API_HOST}%2f.evil/v1/items/{{args.id}}`]) {
        operation({ url });
        expect([url, (await op('/v1/items/7')).code]).toEqual([url, 'CONNECTOR_NOT_FOUND']);
      }
      expect(api.seen).toEqual([]);
    });

    it('checks the host it connects to, a name in another script included, and fills in only credentials the key has', async () => {
      const asked: string[] = [];
      remote = { ...remote, lookup: async (name) => { asked.push(name); return [PUBLIC_ADDRESS]; } };
      operation({ url: `https://b\u00fccher.example:${api.port}/v1/items/{{args.id}}` });
      await keys.set('local', 'KEY', { token: KEY }, [`https://xn--bcher-kva.example:${api.port}`]);
      // The certificate is api.example.com's: the connection went to the checked address, for the name that was checked.
      expect(await op('/v1/items/7')).toMatchObject({ status: 502, code: 'CONNECTOR_TLS' });
      expect(asked).toEqual(['xn--bcher-kva.example']);
      operation();
      expect(await op('/v1/items/7', { headers: { 'x-key': marker('other') } })).toMatchObject({ status: 403, code: 'TOOL_KEY_PLACE_NOT_ALLOWED' });
      operation({ headers: { 'X-Key': '{{credential.other}}' } });
      expect(await op('/v1/items/7', { headers: { 'x-key': marker('other') } })).toMatchObject({ status: 400, code: 'TEMPLATE_CREDENTIAL_MISSING', params: { name: 'credential.other' } });
      expect(api.seen).toEqual([]);
    });

    it('refuses a server whose certificate is not the one its name should have', async () => {
      operation();
      const { key, cert } = certificateFor('other.example.com');
      const wrong = https.createServer({ key, cert }, (_req, res) => res.end('"should not be read"'));
      await new Promise<void>((resolve) => wrong.listen(0, '127.0.0.1', () => resolve()));
      const port = (wrong.address() as { port: number }).port;
      try {
        operation({ url: `https://${API_HOST}:${port}/v1/items/{{args.id}}` });
        await keys.set('local', 'KEY', { token: KEY }, [`https://${API_HOST}:${port}`]);
        expect(await op('/v1/items/7')).toMatchObject({ status: 502, code: 'CONNECTOR_TLS' });
      } finally {
        wrong.closeAllConnections();
        await new Promise((resolve) => wrong.close(resolve));
      }
    });
  });

  describe("a discovery the person started, where its key may go (UA-663, UA-801)", () => {
    const discovery = (url: string, credentialRef = 'KEY', headers: Record<string, string> = HEADERS) => drafts.mint({ partition: 'local', kind: 'mcp', url, headers, credentialRef, name: new URL(url).host });
    const discover = (id: string) => raw('POST', `/connector-draft/${id}/check`);
    const origin = () => new URL(server.url).origin;

    it.each([['denied', ['deny' as const], true], ['with nobody at this Mac', ['always' as const], false]])('a key kept for another address, %s, is sent nowhere and the page hears why', async (_when, answers, attended) => {
      await keys.set('local', 'KEY', { token: KEY }, ['https://elsewhere.example']);
      ask(answers, attended);
      expect(await discover(discovery(server.url))).toMatchObject({ status: 403, code: 'CONNECTOR_KEY_NOT_ALLOWED', params: { address: origin() } });
      expect([server.headers, gate.asked.length, keys.goesTo('local', 'KEY', origin())]).toEqual([[], attended ? 1 : 0, false]);
    });

    it('allowed once, for this discovery alone; allowed always, the key goes there from then on', async () => {
      await keys.set('local', 'KEY', { token: KEY });
      ask(['once', 'always']);
      expect([(await discover(discovery(server.url))).status, keys.addressesOf('local', 'KEY')]).toEqual([200, []]);
      expect([(await discover(discovery(server.url))).status, keys.addressesOf('local', 'KEY')]).toEqual([200, [origin()]]);
      expect((await discover(discovery(server.url))).status).toBe(200);
      expect(gate.asked.map((asked) => [asked.origin, asked.credentialRef, asked.purpose])).toEqual([[origin(), 'KEY', 'connect'], [origin(), 'KEY', 'connect']]);
    });

    it('a key replaced while the question about it is open is not sent on that answer; another account\'s key of the same name is not found', async () => {
      await keys.set('local', 'KEY', { token: KEY });
      let give: (answer: 'once') => void = () => undefined;
      ask([new Promise((resolve) => { give = resolve; })]);
      const answer = discover(discovery(server.url));
      while (!gate.asked.length) await pause(5);
      await keys.set('local', 'KEY', { token: 'the one after' });
      give('once');
      expect(await answer).toMatchObject({ status: 403, code: 'CONNECTOR_KEY_NOT_ON_MAC' });
      await keys.delete('local', 'KEY');
      await keys.set('cus_2', 'KEY', { token: KEY }, [origin()]);
      ask(['always']);
      expect(await discover(discovery(server.url))).toMatchObject({ status: 403, code: 'CONNECTOR_KEY_NOT_ON_MAC' });
      expect([gate.asked, server.headers]).toEqual([[], []]);
    });

    it('a server that needs no key is found unasked', async () => {
      const open = await startFakeMcpHttp();
      try {
        expect((await discover(discovery(open.url, '', {}))).status).toBe(200);
        expect(gate.asked).toEqual([]);
      } finally {
        await open.close();
      }
    });

    it('one on a private network is put to the person adding it; allowed always, the connector they add may use it and the next one may not', async () => {
      await keys.set('local', 'KEY', { token: KEY });
      ask(['always']);
      expect((await discover(discovery(nas.url))).status).toBe(200);
      expect(gate.asked).toEqual([{ name: 'nas.home.arpa:' + new URL(nas.url).port, origin: nas.origin, addresses: [NAS_ADDRESS], credentialRef: 'KEY', viaProxy: false, internalName: true, changed: false, purpose: 'connect' }]);
      expect(gate.approvals.list('local')).toEqual([]);
      gate.gate.connected('local', saved('nas', nas.url));
      expect(gate.approvals.list('local')).toEqual([expect.objectContaining({ connectorId: 'nas', address: nas.origin })]);
      gate.gate.connected('local', saved('copy', nas.url));
      expect(gate.approvals.list('local').map((a) => a.connectorId)).toEqual(['nas']);
    });

    it.each([['denied', true], ['with nobody at this Mac', false]])('one on a private network, %s, is sent nothing and the page hears why', async (_when, attended) => {
      await keys.set('local', 'KEY', { token: KEY });
      ask(['deny'], attended);
      expect(await discover(discovery(nas.url))).toMatchObject({ status: 403, code: 'CONNECTOR_ADDRESS_NOT_ALLOWED', params: { address: nas.origin } });
      expect([nas.dialed, nas.headers]).toEqual([[], []]);
    });

    it('an address no connector may use is refused unasked', async () => {
      await keys.set('local', 'KEY', { token: KEY });
      ask(['always']);
      remote = { ...remote, allowLoopbackHttp: false };
      lookups['nas.home.arpa'] = ['127.0.0.1'];
      expect(await discover(discovery(nas.url))).toMatchObject({ status: 403, code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', params: { host: 'nas.home.arpa' } });
      expect(gate.asked).toEqual([]);
    });
  });

  describe('drafts and tickets', () => {
    const draft = (more: Partial<Parameters<ConnectorDrafts['mint']>[0]> = {}) => drafts.mint({ partition: 'local', kind: 'mcp', url: server.url, headers: HEADERS, credentialRef: 'KEY', name: 'Notes', ...more });

    it('discovers with the address, headers and key the page named, asked as the person adding it', async () => {
      ask(['once']);
      const id = draft({ url: nas.url });
      await keys.set('local', 'KEY', { token: KEY }, []);
      const client = new Client({ name: 'sidecar', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://engine-host/connector-draft/${id}/mcp`), { fetch: socketFetch('local') }));
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('echo');
      await client.close();
      expect(gate.asked[0]).toMatchObject({ origin: nas.origin, purpose: 'connect' });
      expect(nas.headers.every((h) => h.authorization === `Bearer ${KEY}`)).toBe(true);
    });

    it("refuses a draft that is unknown, another partition's, of another kind or expired, and one that was revoked", async () => {
      let now = Date.now();
      drafts = Object.assign(drafts, {});
      const timed = new ConnectorDrafts(() => now);
      const id = draft();
      expect((await raw('POST', `/connector-draft/${id}/check`, { partition: 'acct-2' })).code).toBe('CONNECTOR_DRAFT_UNKNOWN');
      expect((await raw('GET', `/connector-draft/${id}/spec`)).code).toBe('CONNECTOR_DRAFT_UNKNOWN');
      expect((await raw('POST', '/connector-draft/made-up/check')).code).toBe('CONNECTOR_DRAFT_UNKNOWN');
      expect((await raw('POST', `/connector-draft/${id}/check`)).status).toBe(200);
      drafts.revoke(id);
      expect((await raw('POST', `/connector-draft/${id}/check`)).code).toBe('CONNECTOR_DRAFT_UNKNOWN');
      const later = timed.mint({ partition: 'local', kind: 'mcp', url: server.url, headers: {}, credentialRef: '', name: 'x' });
      now += 2 * 60_000 + 1;
      expect(timed.get(later, 'local', 'mcp')).toBeNull();
    });

    it('fetches a spec from a public address with no key, and refuses a private one', async () => {
      api.answers((request, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ openapi: '3.0.0', auth: request.headers.authorization ?? null })); });
      const spec = await raw('GET', `/connector-draft/${drafts.mint({ partition: 'local', kind: 'spec', url: `${api.origin}/openapi.json`, headers: {}, credentialRef: '', name: 'x' })}/spec`);
      expect([spec.status, JSON.parse(spec.text)]).toEqual([200, { openapi: '3.0.0', auth: null }]);
      lookups[API_HOST] = ['10.0.0.9'];
      const refused = await raw('GET', `/connector-draft/${drafts.mint({ partition: 'local', kind: 'spec', url: `${api.origin}/openapi.json`, headers: {}, credentialRef: '', name: 'x' })}/spec`);
      expect(refused).toMatchObject({ status: 403, code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC' });
      expect([api.seen.length, gate.asked]).toEqual([1, []]);
    });

    it('fetches a spec over https only, and hands the engine no more than one byte past its cap', async () => {
      const spec = (url: string) => raw('GET', `/connector-draft/${drafts.mint({ partition: 'local', kind: 'spec', url, headers: {}, credentialRef: '', name: 'x' })}/spec`);
      expect(await spec(`http://${API_HOST}/openapi.json`)).toMatchObject({ status: 403, code: 'UNSAFE_REQUEST_NOT_HTTPS' });
      expect(await spec('file:///etc/passwd')).toMatchObject({ status: 403 });
      api.answers((_request, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end('x'.repeat(5 * 1024 * 1024)); });
      const long = await spec(`${api.origin}/openapi.json`);
      expect([long.status, long.text.length]).toEqual([200, 4 * 1024 * 1024 + 1]);
    });

    it("asks a run's own question with a ticket the run's host minted, and a Chat agent's without one or with a forged one", async () => {
      saved('notes', server.url);
      await keys.set('local', 'KEY', { token: KEY }, []);
      const asked: string[] = [];
      const ticket = tickets.mint({ partition: 'local', connectorId: 'notes', credentialRef: 'KEY', permit: async (found) => { asked.push(found.origin); return true; } });
      expect((await check('notes', 'local', { 'x-engine-ticket': ticket.value })).status).toBe(200);
      expect([asked, gate.asked]).toEqual([[new URL(server.url).origin], []]);
      ask([null]);
      for (const forged of ['made-up', tickets.mint({ partition: 'local', connectorId: 'other', credentialRef: 'KEY', permit: async () => true }).value]) {
        expect((await check('notes', 'local', { 'x-engine-ticket': forged })).code).toBe('CONNECTOR_KEY_NOT_ALLOWED');
      }
      expect(gate.asked.map((a) => a.purpose)).toEqual(['agent', 'agent']);
      ticket.drop();
      expect((await check('notes', 'local', { 'x-engine-ticket': ticket.value })).code).toBe('CONNECTOR_KEY_NOT_ALLOWED');
    });
  });

  it("asks again when the connector names another key than the one a run's ticket was given about: the answer and the key sent are one copy's", async () => {
    saved('notes', server.url, { credentialRef: '' });
    await keys.set('local', 'github_token', { token: KEY }, []);
    const asked: string[] = [];
    // The run started with the connector keyless, and its answer was about no key at all.
    const ticket = tickets.mint({ partition: 'local', connectorId: 'notes', credentialRef: '', permit: async (found) => { asked.push(found.origin); return true; } });
    // The saved row now names a key the run was never asked about (a compromised sidecar, or the person mid-run).
    saved('notes', server.url, { credentialRef: 'github_token' });
    ask([null]);
    const call = await check('notes', 'local', { 'x-engine-ticket': ticket.value });
    expect(call.code).toBe('CONNECTOR_KEY_NOT_ALLOWED');
    expect(asked).toEqual([]);
    expect(gate.asked.map((a) => a.purpose)).toEqual(['agent']);
    expect([server.calls, server.headers]).toEqual([[], []]);
    ticket.drop();
  });

  it('logs one line per request with neither which connector, where it is, what was asked, nor the key', async () => {
    saved('notes', server.url);
    operation();
    await callTool('notes', 'echo', { text: 'a question' });
    await op('/v1/items/secret-item?q=a-query', { headers: { 'x-key': TOKEN_MARKER } });
    await raw('POST', '/connector/gone/mcp', { body: '{"secret": "body"}' });
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.every((line) => line.startsWith('connector gateway'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/notes|gone|api\.example|127\.0|http|echo|question|secret|query|ck-connector|gateway\.key|find_items/i);
    expect(lines.find((line) => line.includes('"kind":"openapi"'))).toMatch(/"route":"connector","kind":"openapi","method":"GET","status":200,"ms":\d+,"sent":0,"received":\d+/);
  });

  it("matches a rendered path against its template as the engine renders one (template.render, encode=True)", () => {
    expect(pathMatches('/v1/items/{{args.id}}', '/v1/items/a%2Fb%3Fc')).toBe(true);
    expect(pathMatches('/v1/{{ args.a }}-{{args.b}}/x', '/v1/1-2/x')).toBe(true);
    expect(pathMatches('/v1/items/{{args.id}}', '/v1/items/a/b')).toBe(false);
    expect(pathMatches('/v1/items', '/v1/items')).toBe(true);
    expect(pathMatches('', '')).toBe(true);
    expect(pathMatches('/v1/items/{{args.id}}', '/v1/items/x?y')).toBe(false);
    expect(pathMatches('/v1/{{args.a}}{{args.b}}', '/v1/')).toBe(true);
    expect(pathMatches('/v1/{{args.a}}.json', '/v1/x.jsonx')).toBe(false);
    expect(pathMatches('/v1/a{{args.a}}a', '/v1/a')).toBe(false);
  });

  it('matches a literal of the template as the path carries it: a space or an ü percent-encoded (UA-962)', () => {
    expect(pathMatches('/v1/my items/{{args.id}}', '/v1/my%20items/7')).toBe(true);
    expect(pathMatches('/v1/grüße/{{args.id}}', '/v1/gr%C3%BC%C3%9Fe/7')).toBe(true);
    expect(pathMatches('/v1/my items/{{args.id}}', '/v1/my items/7')).toBe(false);
  });

  it("answers a path that doesn't match a template with many placeholders at once, and refuses a huge path unread (UA-962)", () => {
    const template = `/v1/${Array.from({ length: 8 }, (_v, i) => `{{args.a${i}}}`).join('-')}-`;
    const started = Date.now();
    expect(pathMatches(template, `/v1/${'-'.repeat(5_000)}x`)).toBe(false);
    expect(pathMatches(template, `/v1/${'-'.repeat(200)}x`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(200);
    expect(pathMatches('/v1/{{args.id}}', `/v1/${'a'.repeat(9_000)}`)).toBe(false);
  });
});
