import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { HeldConnectors } from '../../src/connectors/held';
import type { RemoteOptions } from '../../src/connectors/mcpRemote';
import type { FetchDeps } from '../../src/connectors/safeClient';
import { newToken } from '../../src/engine/auth';
import { connectorCalls } from '../../src/engine/connectorCalls';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineHost } from '../../src/engine/hostServer';
import { engineRequest, openRequest } from '../../src/engine/unixHttp';
import { connectorKeys, MemoryVault } from '../../src/runner/secrets';
import { tempStore } from '../facade/handlers/fakeRequest';
import { addressGate } from '../helpers/addressGate';
import { NAS_ADDRESS, PrivateMcp, startPrivateMcp } from '../helpers/privateServer';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startFakeMcpHttp } = require('../fake-mcp/http-server.js') as {
  startFakeMcpHttp(options?: { token?: string; intercept?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean }): Promise<{ url: string; calls: { tool: string; arguments: unknown }[]; headers: Record<string, string>[]; close(): Promise<void> }>;
};

const KEY = `ck-connector-${'c'.repeat(20)}`;
const HEADERS = { Authorization: 'Bearer {{credential.token}}' };
const TOOLS = [{ name: 'echo', description: 'Returns its text.' }, { name: 'authorized', description: 'Says whether the key was right.' }];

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

  beforeAll(async () => {
    server = await startFakeMcpHttp({ token: KEY });
    nas = await startPrivateMcp({ token: KEY });
  });

  beforeEach(async () => {
    temp = tempStore();
    keys = connectorKeys(new MemoryVault());
    await keys.set('KEY', { token: KEY });
    gate = addressGate(['deny']);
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
          items: { load: async () => undefined, connector: (partition, id) => temp.store.connector(partition, id) },
          connectors: new HeldConnectors(temp.store, keys), addressGate: gate.gate, remote, fetch: apiFetch, kept: (value) => kept.push(value),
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

  it("calls none but the connector's approved tools, and none of another account's connectors", async () => {
    saved('notes', server.url);
    expect(await call('notes', { tool: 'fail' })).toMatchObject({ status: 200, isError: true, text: 'Notes has no tool named fail.' });
    expect(await call('notes', { tool: 'echo' }, 'acct-2')).toMatchObject({ status: 404, code: 'MCP_SERVER_NOT_FOUND' });
    expect(await call('gone', { tool: 'echo' })).toMatchObject({ status: 404, code: 'MCP_SERVER_NOT_FOUND' });
    expect(await call('notes', { tool: 'echo', arguments: 'text' })).toMatchObject({ status: 400, code: 'INVALID_INPUT' });
    expect(await call('notes', { tool: 'echo', arguments: { text: 'x'.repeat(100_001) } })).toMatchObject({ status: 200, isError: true });
    expect([server.headers, kept]).toEqual([[], []]);
  });

  it("says a connector's key isn't on this Mac, and sends nothing without it", async () => {
    saved('notes', server.url, { credentialRef: 'NONE' });
    expect(await call('notes', { tool: 'echo' })).toMatchObject({ status: 200, isError: true, text: "Notes's key isn't on this Mac." });
    expect(server.headers).toEqual([]);
  });

  it('a server on a private network is reached once the person allows it, at the address that was checked, and not asked about again until the app quits', async () => {
    remote = nas.remote;
    gate = addressGate(['once', 'deny']);
    saved('nas', nas.url);
    for (let i = 0; i < 3; i++) expect(await call('nas', { tool: 'authorized', agentName: 'Researcher' })).toMatchObject({ text: 'authorized', isError: false });
    expect(gate.asked).toHaveLength(1);
    expect(gate.asked[0]).toMatchObject({ name: 'Notes', origin: nas.origin, addresses: [NAS_ADDRESS], credentialRef: 'KEY', purpose: 'agent', by: { agentName: 'Researcher', stepName: null } });
    expect(new Set(nas.dialed)).toEqual(new Set([NAS_ADDRESS]));
  });

  it('a Deny is said as one, holds without another question, and ends when the person takes it back', async () => {
    remote = nas.remote;
    gate = addressGate(['deny', 'once']);
    saved('nas', nas.url);
    for (let i = 0; i < 2; i++) {
      const refused = await call('nas', { tool: 'authorized' });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^The person at this Mac chose Deny for https:\/\/nas\.home\.arpa:\d+, so they aren't asked about it again until .+ Settings › Connectors/);
    }
    expect([gate.asked.length, nas.headers.length, nas.dialed.length]).toEqual([1, 0, 0]);
    expect(gate.gate.askAgain('local', 'nas')).toBe(true);
    expect(await call('nas', { tool: 'authorized' })).toMatchObject({ text: 'authorized' });
  });

  it('a question nobody answers is a no in words; a sidecar that hung up takes it back, and nothing is sent however it is answered then', async () => {
    remote = nas.remote;
    gate = addressGate([null]);
    saved('nas', nas.url);
    expect((await call('nas', { tool: 'authorized' })).text).toContain("wasn't allowed on this Mac");

    let give: (answer: 'always') => void = () => undefined;
    gate = addressGate([new Promise((resolve) => { give = resolve; })]);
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
    const lookup = async (name: string) => (name === 'meta.example.com' ? ['169.254.169.254'] : ['10.0.0.5']);
    remote = { lookup };
    const sent: string[] = [];
    apiFetch = { lookup, fetch: async (url) => { sent.push(url); return new Response('{}'); } };
    gate = addressGate(['always']);
    saved('meta', 'https://meta.example.com/mcp');
    expect((await call('meta', { tool: 'echo' })).isError).toBe(true);
    operation('https://api.corp.example/v1/items');
    expect((await call('api', { tool: 'find_items', arguments: { q: 'x' } })).text).toContain('could not be called');
    expect([gate.asked, sent]).toEqual([[], []]);
  });

  const operation = (url: string) => temp.store.putConnector('local', {
    id: 'api', kind: 'openapi', label: 'Items', ref: 'https://api.example.com/openapi.json', credentialRef: 'KEY',
    operations: [{ name: 'find_items', description: 'Finds items.', parameters: { type: 'object', properties: { q: { type: 'string' } } }, request: { method: 'GET', url, headers: { 'X-Key': '{{credential.token}}' }, query: { q: '{{args.q}}' } }, responseTransform: null }],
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
