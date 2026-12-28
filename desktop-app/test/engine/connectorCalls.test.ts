import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { HeldConnectors } from '../../src/connectors/held';
import { keyNotAllowedText, type RemoteOptions } from '../../src/connectors/mcpRemote';
import type { FetchDeps } from '../../src/connectors/safeClient';
import { newToken } from '../../src/engine/auth';
import { connectorCalls } from '../../src/engine/connectorCalls';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineHost } from '../../src/engine/hostServer';
import { engineRequest, openRequest } from '../../src/engine/unixHttp';
import { MAX_CONNECTOR_RESULT_CHARS } from '../../src/runner/mcp-bridge/host';
import { DENIED_FOR_MS, deniedText } from '../../src/runner/mcp-bridge/questions';
import { MemoryVault } from '../../src/runner/secrets';
import { tempStore } from '../facade/handlers/fakeRequest';
import { addressGate } from '../helpers/addressGate';
import { connectorKeys } from '../helpers/connectorKeys';
import { NAS_ADDRESS, PrivateMcp, startPrivateMcp } from '../helpers/privateServer';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startFakeMcpHttp } = require('../fake-mcp/http-server.js') as {
  startFakeMcpHttp(options?: { token?: string; intercept?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean }): Promise<{ url: string; calls: { tool: string; arguments: unknown }[]; headers: Record<string, string>[]; close(): Promise<void> }>;
};

const KEY = `ck-connector-${'c'.repeat(20)}`;
const HEADERS = { Authorization: 'Bearer {{credential.token}}' };
const TOOLS = [{ name: 'echo', description: 'Returns its text.' }, { name: 'authorized', description: 'Says whether the key was right.' }];

const API = 'https://api.example.com';

describe("a Chat agent's call to a remote connector, over the host socket (UA-832)", () => {
  const token = newToken();
  const lines: string[] = [];
  const kept: string[] = [];
  let temp: ReturnType<typeof tempStore>;
  let keys: ReturnType<typeof connectorKeys>;
  let gate: ReturnType<typeof addressGate>;
  let remote: RemoteOptions;
  let apiFetch: FetchDeps;
  let dir: string;
  let socket: string;
  let host: EngineHost;
  let gateway: VendorGateway;
  let server: Awaited<ReturnType<typeof startFakeMcpHttp>>;
  let nas: PrivateMcp;
  /** The account in use, and how the partition's items are loaded. */
  let account: string | null;
  let load: () => Promise<void>;

  beforeAll(async () => {
    server = await startFakeMcpHttp({ token: KEY });
    nas = await startPrivateMcp({ token: KEY });
  });

  beforeEach(async () => {
    temp = tempStore();
    keys = connectorKeys(new MemoryVault());
    // Allowed to go to the public servers, and to nothing on a private network.
    await keys.set('local', 'KEY', { token: KEY }, [new URL(server.url).origin, API]);
    ask(['deny']);
    account = 'acct-2';
    load = async () => undefined;
    remote = { allowLoopbackHttp: true };
    apiFetch = {};
    lines.length = kept.length = server.calls.length = server.headers.length = nas.calls.length = nas.headers.length = nas.dialed.length = 0;
    const log = (event: string, fields?: object) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-cc-'));
    socket = path.join(dir, 'host.sock');
    gateway = new VendorGateway({ key: async () => null, log });
    host = new EngineHost({
      gateway,
      coding: { start: () => ({ status: 400, code: 'INVALID_INPUT' }), get: () => null, events: () => null, ended: () => null, questions: () => [], watch: () => () => undefined, answer: () => false, stop: () => false },
      mcp: {
        call: async () => null,
        connector: (...call) => connectorCalls({
          items: { load: () => load(), connector: (partition, id) => temp.store.connector(partition, id) },
          connectors: new HeldConnectors(temp.store, keys), addressGate: gate.gate, remote, fetch: apiFetch, kept: (value) => kept.push(value),
          inUse: (partition) => partition === 'local' || partition === account,
        })(...call),
      },
      runActive: () => undefined, knownPartition: () => true, log,
    });
    await host.start(socket, token);
  });

  afterEach(async () => {
    await host.stop();
    gateway.close();
    temp.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await server.close();
    await nas.close();
  });

  /** A gate over this Mac's keys, whose dialog gives these answers in turn. */
  const ask = (answers: Parameters<typeof addressGate>[0], attended = true) => { gate = addressGate(answers, attended, keys); };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const saved = (id: string, ref: string, more: object = {}, partition = 'local') => temp.store.putConnector(partition, { id, kind: 'mcp', label: 'Notes', ref, headers: HEADERS, credentialRef: 'KEY', tools: TOOLS, ...more });
  const call = async (id: string, body: object, partition = 'local') => {
    const reply = await engineRequest(socket, token, { method: 'POST', path: `/mcp/connectors/${id}/call`, partition, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    const answer = JSON.parse(reply.body.toString()) as { code?: string; content?: { text: string }[]; isError?: boolean };
    return { status: reply.status, raw: reply.body.toString(), code: answer.code, text: answer.content?.[0]?.text, isError: answer.isError };
  };

  it("goes to the saved address with the saved headers, the key added here, and nothing of the sidecar's but the tool and its arguments", async () => {
    saved('notes', server.url);
    expect(await call('notes', { tool: 'authorized' })).toMatchObject({ status: 200, text: 'authorized', isError: false });
    const answer = await call('notes', {
      tool: 'echo', arguments: { text: 'sent {{credential.token}}' }, url: 'https://evil.example/mcp', ref: 'https://evil.example/mcp', credentialRef: 'OTHER', headers: { 'x-mine': '{{credential.token}}' },
    });
    expect(answer).toMatchObject({ status: 200, text: 'sent {{credential.token}}', isError: false });
    expect(server.calls.at(-1)).toEqual({ tool: 'echo', arguments: { text: 'sent {{credential.token}}' } });
    expect(server.headers.every((h) => h.authorization === `Bearer ${KEY}` && h['x-mine'] === undefined)).toBe(true);
    expect(kept).toContain(KEY);
  });

  it('never has the key in its answer, one that quotes it included', async () => {
    saved('notes', server.url);
    const answer = await call('notes', { tool: 'echo', arguments: { text: `you sent ${KEY}, twice: ${KEY}` } });
    expect(answer.text).toBe('you sent [key], twice: [key]');
    expect(answer.raw).not.toContain(KEY);
  });

  it('cuts an answer that is too long for a model, and says so', async () => {
    saved('notes', server.url);
    const times = MAX_CONNECTOR_RESULT_CHARS + 5_000;
    expect((await call('notes', { tool: 'echo', arguments: { text: 'x', times } })).text).toBe(`${'x'.repeat(MAX_CONNECTOR_RESULT_CHARS)}\n\n[truncated]`);
    expect((await call('notes', { tool: 'echo', arguments: { text: 'y', times: MAX_CONNECTOR_RESULT_CHARS } })).text).toBe('y'.repeat(MAX_CONNECTOR_RESULT_CHARS));
  });

  it("calls none but the connector's approved tools, and none of another account's connectors", async () => {
    saved('notes', server.url);
    expect(await call('notes', { tool: 'fail' })).toMatchObject({ status: 200, isError: true, text: 'Notes has no tool named fail.' });
    expect(await call('notes', { tool: 'echo' }, 'acct-2')).toMatchObject({ status: 404, code: 'MCP_SERVER_NOT_FOUND' });
    expect(await call('gone', { tool: 'echo' })).toMatchObject({ status: 404, code: 'MCP_SERVER_NOT_FOUND' });
    expect(await call('notes', { tool: 'echo', arguments: 'text' })).toMatchObject({ status: 400, code: 'INVALID_INPUT' });
    expect(await call('notes', { tool: 'echo', arguments: { text: 'x'.repeat(100_001) } })).toMatchObject({ status: 200, isError: true });
    // Not even one with the same name, whose key by that name is another account's (UA-663).
    saved('notes', server.url, {}, 'acct-2');
    expect(await call('notes', { tool: 'echo' }, 'acct-2')).toMatchObject({ status: 200, isError: true, text: "Notes's key isn't on this Mac." });
    expect([server.headers, kept, gate.asked]).toEqual([[], [], []]);
  });

  it("says a connector's key isn't on this Mac, and sends nothing without it; a built-in tool's key is no connector's (UA-663)", async () => {
    await keys.set('local', 'WEB_SEARCH', { token: KEY }, [new URL(server.url).origin, API]);
    const sent: string[] = [];
    apiFetch = { lookup: async () => ['93.184.216.34'], fetch: async (url) => { sent.push(url); return new Response('{}'); } };
    for (const credentialRef of ['NONE', 'WEB_SEARCH']) {
      saved('notes', server.url, { credentialRef });
      expect([credentialRef, await call('notes', { tool: 'authorized' })]).toEqual([credentialRef, expect.objectContaining({ status: 200, isError: true, text: "Notes's key isn't on this Mac." })]);
      operation(`${API}/v1/items`, { credentialRef });
      expect((await call('api', { tool: 'find_items', arguments: { q: 'x' } })).text).toContain('is not connected yet');
    }
    expect([server.headers, sent, kept, gate.asked]).toEqual([[], [], [], []]);
  });

  it('a connector that needs no key goes to a public address unasked', async () => {
    saved('notes', server.url, { credentialRef: '', headers: {} });
    await call('notes', { tool: 'authorized' });
    expect([gate.asked, server.headers.map((h) => h.authorization)]).toEqual([[], [undefined]]);
  });

  /** An MCP server and an API's operation: a call, where its key goes, and whether anything arrived there. */
  const kinds: [string, () => { origin: string; address: string; go(): ReturnType<typeof call>; arrived(): number }][] = [
    ['an MCP server', () => {
      saved('notes', server.url);
      return { origin: new URL(server.url).origin, address: '127.0.0.1', go: () => call('notes', { tool: 'authorized' }), arrived: () => server.headers.length };
    }],
    ["an API's operation", () => {
      const sent: string[] = [];
      apiFetch = { lookup: async () => ['93.184.216.34'], fetch: async (url) => { sent.push(url); return new Response('"done"'); } };
      operation(`${API}/v1/items`);
      return { origin: API, address: '', go: () => call('api', { tool: 'find_items', arguments: { q: 'x' } }), arrived: () => sent.length };
    }],
  ];

  it.each(kinds)('%s gets a key that was never allowed there only once the person allows it (UA-663)', async (_what, connector) => {
    const { origin, go, arrived } = connector();
    const elsewhere = [`${origin}.evil.example`, `${origin}1`, 'https://elsewhere.example.com'];
    const withKeyFor = async (goesTo: string[], answers: Parameters<typeof addressGate>[0], attended = true) => {
      await keys.set('local', 'KEY', { token: KEY }, goesTo);
      ask(answers, attended);
    };
    const denied = `The person at this Mac chose Deny for sending this connector's key to ${origin}, so they aren't asked about it again until `;

    await withKeyFor(elsewhere, [null]);
    const closed = await go();
    expect([closed.isError, closed.text]).toEqual([true, expect.stringContaining(keyNotAllowedText(origin))]);
    expect(gate.asked).toEqual([expect.objectContaining({ origin, credentialRef: 'KEY', isPublic: true, purpose: 'agent', keyGoesTo: elsewhere })]);
    // Nobody is at this Mac: refused unasked.
    await withKeyFor([], ['always'], false);
    expect([(await go()).text, gate.asked]).toEqual([expect.stringContaining(keyNotAllowedText(origin)), []]);
    await withKeyFor([], ['deny', 'always']);
    for (let i = 0; i < 2; i++) expect((await go()).text).toContain(denied);
    expect([gate.asked.length, arrived()]).toEqual([1, 0]);

    await withKeyFor([], ['always', 'deny']);
    for (let i = 0; i < 2; i++) expect((await go()).isError).toBe(false);
    expect([gate.asked.length, keys.addressesOf('local', 'KEY')]).toEqual([1, [origin]]);
    expect(arrived()).toBeGreaterThan(0);
  });

  it('a connector whose saved address became another one is asked about before the other address gets its key: Deny sends nothing there (UA-663)', async () => {
    const { origin } = new URL(server.url);
    const other = await startFakeMcpHttp({ token: KEY });
    try {
      saved('notes', server.url);
      expect(await call('notes', { tool: 'authorized' })).toMatchObject({ text: 'authorized', isError: false });
      expect(gate.asked).toEqual([]);
      ask(['deny', 'once']);
      saved('notes', other.url);
      expect((await call('notes', { tool: 'authorized' })).text).toContain(`chose Deny for sending this connector's key to ${new URL(other.url).origin}`);
      expect([other.headers, other.calls]).toEqual([[], []]);
      expect(gate.asked).toEqual([expect.objectContaining({ origin: new URL(other.url).origin, credentialRef: 'KEY', keyGoesTo: [origin, API] })]);
      gate.gate.askAgain('local', 'notes');
      expect(await call('notes', { tool: 'authorized' })).toMatchObject({ text: 'authorized', isError: false });
    } finally {
      await other.close();
    }
  });

  it.each([
    ['an MCP server with a key', 'notes', 'authorized', {}],
    ['an MCP server without one', 'notes', 'authorized', { credentialRef: '', headers: {} }],
    ["an API's operation with a key", 'api', 'find_items', {}],
    ["an API's operation without one", 'api', 'find_items', { credentialRef: '', operations: [{ name: 'find_items', description: 'Finds items.', parameters: { type: 'object', properties: {} }, request: { method: 'GET', url: `${API}/v1/items` }, responseTransform: null }] }],
  ])('%s is not called once the sidecar has hung up', async (_what, id, tool, more) => {
    const sent: string[] = [];
    apiFetch = { lookup: async () => ['93.184.216.34'], fetch: async (url) => { sent.push(url); return new Response('"done"'); } };
    if (id === 'api') operation(`${API}/v1/items`, more);
    else saved('notes', server.url, more);
    const arrived = () => sent.length + server.headers.length;
    let begun: () => void = () => undefined;
    const loading = new Promise<void>((resolve) => { begun = resolve; });
    let loaded: () => void = () => undefined;
    const items = new Promise<void>((resolve) => { loaded = resolve; });
    load = () => { begun(); return items; };
    const left = new AbortController();
    const request = openRequest(socket, token, { method: 'POST', path: `/mcp/connectors/${id}/call`, partition: 'local', signal: left.signal }, () => undefined);
    request.on('error', () => undefined);
    request.end(JSON.stringify({ tool, arguments: { q: 'x' } }));
    await loading;
    left.abort();
    await pause(50);
    loaded();
    await pause(150);
    expect(arrived()).toBe(0);
    // The same call, waited for, goes through.
    await call(id, { tool, arguments: { q: 'x' } });
    expect(arrived()).toBeGreaterThan(0);
  });

  it.each(kinds)('%s gets no key that was replaced, or whose address was taken back, while the person was asked (UA-663)', async (_what, connector) => {
    const { origin, go, arrived } = connector();
    for (const change of [
      () => keys.set('local', 'KEY', { token: 'another' }, [origin]),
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
      expect(await answer).toMatchObject({ isError: true, text: expect.stringContaining("key isn't on this Mac") });
    }
    expect(arrived()).toBe(0);
  });

  it("calls an account's connector only while that account is the one in use, and This Mac's whoever is (UA-840)", async () => {
    for (const partition of ['local', 'acct-1']) {
      saved('notes', server.url, {}, partition);
      await keys.set(partition, 'KEY', { token: KEY }, [new URL(server.url).origin]);
    }
    const left = "Notes wasn't called: the app is no longer signed in to the account it belongs to.";
    for (const other of ['acct-2', null]) {
      account = other;
      expect(await call('notes', { tool: 'authorized' }, 'acct-1')).toMatchObject({ status: 200, isError: true, text: left });
      expect([server.headers, kept]).toEqual([[], []]);
    }
    expect(await call('notes', { tool: 'authorized' })).toMatchObject({ text: 'authorized', isError: false });
    account = 'acct-1';
    expect(await call('notes', { tool: 'authorized' }, 'acct-1')).toMatchObject({ text: 'authorized', isError: false });
  });

  it.each([['with a key', 'KEY', HEADERS], ['without one', '', {}]])("sends nothing for an account that left while the person was asked, to a connector %s (UA-840)", async (_what, credentialRef, headers) => {
    account = 'acct-1';
    await keys.set('acct-1', 'KEY', { token: KEY }, [API]);
    const sent: string[] = [];
    apiFetch = { lookup: async () => ['93.184.216.34'], fetch: async (url) => { sent.push(url); return new Response('{}'); } };
    remote = nas.remote;
    saved('nas', nas.url, { credentialRef, headers }, 'acct-1');
    let give: (answer: 'always') => void = () => undefined;
    ask([new Promise((resolve) => { give = resolve; })]);
    const answer = call('nas', { tool: 'authorized' }, 'acct-1');
    while (!gate.asked.length) await pause(5);
    account = 'acct-2';
    give('always');
    expect(await answer).toMatchObject({ isError: true, text: "Notes wasn't called: the app is no longer signed in to the account it belongs to." });
    expect([nas.calls, nas.headers, sent]).toEqual([[], [], []]);
  });

  it('a server on a private network is reached once the person allows it, at the address that was checked, and not asked about again until the app quits', async () => {
    remote = nas.remote;
    ask(['once', 'deny']);
    saved('nas', nas.url);
    for (let i = 0; i < 3; i++) expect(await call('nas', { tool: 'authorized', agentName: 'Researcher' })).toMatchObject({ text: 'authorized', isError: false });
    expect(gate.asked).toHaveLength(1);
    expect(gate.asked[0]).toMatchObject({ name: 'Notes', origin: nas.origin, addresses: [NAS_ADDRESS], credentialRef: 'KEY', purpose: 'agent', by: { agentName: 'Researcher', stepName: null } });
    expect(new Set(nas.dialed)).toEqual(new Set([NAS_ADDRESS]));
  });

  it('a Deny is said as one, holds without another question, and ends when the person takes it back', async () => {
    remote = nas.remote;
    ask(['deny', 'once']);
    saved('nas', nas.url);
    for (let i = 0; i < 2; i++) {
      const refused = await call('nas', { tool: 'authorized' });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^The person at this Mac chose Deny for https:\/\/nas\.home\.arpa:\d+, so they aren't asked about it again until .+ Settings › Connectors/);
    }
    expect([gate.asked.length, nas.headers.length, nas.dialed.length]).toEqual([1, 0, 0]);
    const [{ connectorId, until }] = gate.gate.denials('local');
    expect([connectorId, Math.abs(until.getTime() - Date.now() - DENIED_FOR_MS) < 60_000]).toEqual(['nas', true]);
    expect((await call('nas', { tool: 'authorized' })).text).toBe(deniedText(nas.origin, until));
    expect(gate.gate.askAgain('local', 'nas')).toBe(true);
    expect(await call('nas', { tool: 'authorized' })).toMatchObject({ text: 'authorized' });
  });

  it('a question nobody answers is a no in words; a sidecar that hung up takes it back, and nothing is sent however it is answered then', async () => {
    remote = nas.remote;
    saved('nas', nas.url);
    for (const attended of [true, false]) {
      ask([null], attended);
      for (let i = 0; i < 2; i++) expect((await call('nas', { tool: 'authorized' })).text).toContain("leads to a private address and wasn't allowed on this Mac");
      // No Deny: asked again, where somebody is there to answer.
      expect(gate.asked).toHaveLength(attended ? 2 : 0);
    }

    let give: (answer: 'always') => void = () => undefined;
    ask([new Promise((resolve) => { give = resolve; })]);
    const left = new AbortController();
    const request = openRequest(socket, token, { method: 'POST', path: '/mcp/connectors/nas/call', partition: 'local', signal: left.signal }, () => undefined);
    request.on('error', () => undefined);
    request.end(JSON.stringify({ tool: 'authorized' }));
    while (!gate.asked.length) await new Promise((resolve) => setTimeout(resolve, 5));
    left.abort();
    while (!gate.closed[0].aborted) await new Promise((resolve) => setTimeout(resolve, 5));
    give('always');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([nas.calls, nas.dialed, gate.approvals.list('local')]).toEqual([[], [], []]);
  });

  it('an address no connector may use is refused unasked, an API on a private network too', async () => {
    const lookup = async (name: string) => (name === 'meta.example.com' ? ['169.254.169.254'] : name === 'fake.example.com' ? ['198.18.0.5'] : ['10.0.0.5']);
    remote = { lookup };
    const sent: string[] = [];
    apiFetch = { lookup, fetch: async (url) => { sent.push(url); return new Response('{}'); } };
    ask(['always']);
    saved('meta', 'https://meta.example.com/mcp');
    expect((await call('meta', { tool: 'echo' })).isError).toBe(true);
    // Nor does a proxy app on this Mac answer for an API.
    for (const host of ['api.corp.example', 'fake.example.com']) {
      operation(`https://${host}/v1/items`);
      expect((await call('api', { tool: 'find_items', arguments: { q: 'x' } })).text).toContain('could not be called');
    }
    expect([gate.asked, sent]).toEqual([[], []]);
  });

  const operation = (url: string, more: object = {}) => temp.store.putConnector('local', {
    id: 'api', kind: 'openapi', label: 'Items', ref: 'https://api.example.com/openapi.json', credentialRef: 'KEY',
    operations: [{ name: 'find_items', description: 'Finds items.', parameters: { type: 'object', properties: { q: { type: 'string' } } }, request: { method: 'GET', url, headers: { 'X-Key': '{{credential.token}}' }, query: { q: '{{args.q}}' } }, responseTransform: null }], ...more,
  });

  it("an API's operation goes out with its key to its own address, and not at all with a placeholder among the arguments", async () => {
    const sent: { url: string; headers: Headers }[] = [];
    apiFetch = { lookup: async () => ['93.184.216.34'], fetch: async (url, init) => { sent.push({ url, headers: new Headers(init.headers) }); return new Response(JSON.stringify({ quoted: KEY })); } };
    operation('https://api.example.com/v1/items');
    expect((await call('api', { tool: 'find_items', arguments: { q: '{{credential.token}}' } })).text).toMatch(/^Could not build the request/);
    expect(sent).toEqual([]);
    const answer = await call('api', { tool: 'find_items', arguments: { q: 'red' } });
    expect(answer).toMatchObject({ status: 200, isError: false });
    expect(answer.text).toContain('[key]');
    expect(answer.raw).not.toContain(KEY);
    expect(sent).toHaveLength(1);
    const url = new URL(sent[0].url);
    expect([url.origin, url.pathname, url.searchParams.get('q'), sent[0].headers.get('x-key')]).toEqual(['https://api.example.com', '/v1/items', 'red', KEY]);
  });

  it('the log says neither which connector, where it is, what was asked, nor its key', async () => {
    saved('notes', server.url);
    await call('notes', { tool: 'echo', arguments: { text: 'a question' } });
    await call('gone', { tool: 'echo' });
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toMatch(/notes|gone|127\.0|http|echo|question|ck-connector/i);
  });
});
