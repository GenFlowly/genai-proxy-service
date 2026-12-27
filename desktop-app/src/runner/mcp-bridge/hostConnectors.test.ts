import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createClaudeCodeAdapter } from '../../adapters/claude-code';
import { createCodexAdapter } from '../../adapters/codex';
import { createOpenCodeAdapter } from '../../adapters/opencode';
import { PERMISSION_LEVELS, type McpStdioServer } from '../../adapters/types';
import { HeldConnectors } from '../../connectors/held';
import { BuildStore } from '../../store/buildStore';
import { plant, scan } from '../../../test/helpers/secretScan';
import { addressGate, keyAddresses } from '../../../test/helpers/addressGate';
import { connectorKeys } from '../../../test/helpers/connectorKeys';
import { answeringGate } from '../../../test/helpers/localServerGate';
import { NAS, NAS_ADDRESS, PrivateMcp, startPrivateMcp } from '../../../test/helpers/privateServer';
import type { ApiReply } from '../api';
import type { JobMcpServer } from '../job';
import { MemorySecrets, MemoryVault } from '../secrets';
import { importOperations, previewSpec } from '../../connectors/openapi';
import { fakeFetch, lookup } from '../../../test/connectors/fakeNetwork';
import { ConnectorAddressGate } from './addressApproval';
import { leftOutText, McpHost, McpHostOptions } from './host';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startFakeMcpHttp } = require('../../../test/fake-mcp/http-server.js') as { startFakeMcpHttp(options?: { token?: string }): Promise<{ url: string; calls: { tool: string; arguments: unknown }[]; headers: Record<string, string>[]; close(): Promise<void> }> };

const FAKE_SERVER = path.join(__dirname, '../../../test/fake-mcp/server.js');
const RUNNER = '7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const withSecret: JobMcpServer = { kind: 'local', id: 'lms_1', name: 'Fake local', command: process.execPath, args: [FAKE_SERVER], secretNames: ['FAKE_TOKEN'] };
const noSecret: JobMcpServer = { kind: 'local', id: 'lms_2', name: 'Plain local', command: process.execPath, args: [FAKE_SERVER], secretNames: [] };

jest.setTimeout(30_000);

async function connect(server: McpStdioServer): Promise<Client> {
  const client = new Client({ name: 'test-cli', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...server.env, PATH: process.env.PATH ?? '' }, stderr: 'ignore' }));
  return client;
}

const textOf = (result: unknown) => ((result as { content: { text: string }[] }).content ?? []).map((c) => c.text).join('');

function setup(overrides: Partial<McpHostOptions> = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-store-'));
  const store = new BuildStore(path.join(storeDir, 'index.sqlite'));
  const vault = new MemoryVault();
  const keys = connectorKeys(vault);
  const secrets = new MemorySecrets();
  const api = {
    mcpTools: jest.fn(async (): Promise<ApiReply> => ({ status: 401, body: null })),
    mcpCall: jest.fn(async (): Promise<ApiReply> => ({ status: 401, body: null })),
    reportLocalTools: jest.fn(async (): Promise<ApiReply> => ({ status: 200, body: {} })),
  };
  const recorded: Record<string, unknown>[] = [];
  const log = jest.fn();
  const options: McpHostOptions = {
    runnerId: RUNNER, jobId: 'job_1', servers: [], api, secrets,
    askSecret: jest.fn(async () => null),
    reported: { has: () => true, add: () => undefined },
    env: { PATH: process.env.PATH ?? '' }, log, tempDir, gate: answeringGate().gate,
    connectors: { held: new HeldConnectors(store, keys), partition: 'local', addressGate: addressGate(['deny'], true, keys).gate, remote: { allowLoopbackHttp: true, timeoutMs: 5_000 } },
    recordCall: (record) => recorded.push(record),
    ...overrides,
  };
  return {
    options, store, keys, secrets, api, recorded, log, tempDir,
    cleanup: () => {
      store.close();
      fs.rmSync(storeDir, { recursive: true, force: true });
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

describe("McpHost and this Mac's connectors (UA-570)", () => {
  const decoys = plant('connector key');
  let remote: Awaited<ReturnType<typeof startFakeMcpHttp>>;
  let host: McpHost | undefined;
  const clients: Client[] = [];
  let t: ReturnType<typeof setup>;
  beforeEach(async () => {
    remote = await startFakeMcpHttp({ token: decoys.token });
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
    await host?.close();
    host = undefined;
    await remote.close();
    t?.cleanup();
  });

  const connectFake = (credentialRef = 'FAKE') => t.store.putConnector('local', {
    id: 'fake_remote', kind: 'mcp', label: 'Fake remote', ref: remote.url, credentialRef, headers: credentialRef ? { Authorization: 'Bearer {{credential.token}}' } : {},
    tools: [{ name: 'echo', description: 'Returns its text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }, { name: 'fail', description: 'Always fails.' }],
  });

  it('serves a connector this Mac holds from the app: its approved tools, each call made here with the key, recorded, never through our server', async () => {
    t = setup({ servers: [{ kind: 'connector', id: 'fake_remote', name: 'Fake remote' }] });
    connectFake();
    await t.keys.set('local', 'FAKE', { token: decoys.token }, [new URL(remote.url).origin]);
    host = await McpHost.start(t.options);
    // The adapter reports its calls, as it does a local server's: our server never hears of them.
    expect(host.servers).toEqual([expect.objectContaining({ name: 'fake-remote', kind: 'local', command: '/usr/bin/nc' })]);
    const cli = await connect(host.servers[0]);
    clients.push(cli);
    expect((await cli.listTools()).tools.map((tool) => tool.name)).toEqual(['echo', 'fail']);
    expect(textOf(await cli.callTool({ name: 'echo', arguments: { text: 'hello' } }))).toBe('hello');
    const failed = await cli.callTool({ name: 'fail', arguments: {} });
    expect([failed.isError, textOf(failed)]).toEqual([true, 'it failed']);
    // A tool the person didn't approve isn't called, though the server has it.
    const unapproved = await cli.callTool({ name: 'slow', arguments: {} });
    expect([unapproved.isError, textOf(unapproved)]).toEqual([true, 'No tool named slow.']);
    expect(remote.calls.map((c) => c.tool)).toEqual(['echo', 'fail']);
    expect(remote.headers.every((h) => h.authorization === `Bearer ${decoys.token}`)).toBe(true);
    expect(t.api.mcpTools).not.toHaveBeenCalled();
    expect(t.api.mcpCall).not.toHaveBeenCalled();
    expect(t.recorded).toEqual([
      expect.objectContaining({ connector: 'fake_remote', server: 'fake-remote', tool: 'echo', arguments: '{"text":"hello"}', status: 'used', excerpt: 'hello', resultChars: 5, isError: false }),
      expect.objectContaining({ tool: 'fail', status: 'used', isError: true }),
      expect.objectContaining({ tool: 'slow', status: 'refused', code: 'CODING_MCP_TOOL_NOT_FOUND' }),
    ]);
    // The key is in the app's process only: not in the CLI's setup, its folder, the record or a log line.
    const folder = fs.readdirSync(host.dir).map((name) => fs.statSync(path.join(host!.dir, name)).isFile() ? fs.readFileSync(path.join(host!.dir, name), 'utf8') : '').join('\n');
    expect(scan(decoys, { captures: { servers: JSON.stringify(host.servers), folder, recorded: JSON.stringify(t.recorded), log: JSON.stringify(t.log.mock.calls) } })).toEqual([]);
  });

  it("says why a call didn't go through when the key is gone or the server is down, and tries again on the next call", async () => {
    t = setup({ servers: [{ kind: 'connector', id: 'fake_remote', name: 'Fake remote' }] });
    connectFake();
    await t.keys.set('local', 'FAKE', { token: 'wrong-key' }, [new URL(remote.url).origin]);
    host = await McpHost.start(t.options);
    const cli = await connect(host.servers[0]);
    clients.push(cli);
    const refused = await cli.callTool({ name: 'echo', arguments: { text: 'x' } });
    expect([refused.isError, textOf(refused)]).toEqual([true, "The call to echo didn't go through (MCP_UNREACHABLE)."]);
    await t.keys.set('local', 'FAKE', { token: decoys.token }, [new URL(remote.url).origin]);
    expect(textOf(await cli.callTool({ name: 'echo', arguments: { text: 'again' } }))).toBe('again');
    await t.keys.delete('local', 'FAKE');
    expect(t.recorded.map((r) => [r.status, r.code ?? null])).toEqual([['failed', 'MCP_UNREACHABLE'], ['used', null]]);
  });

  it("goes through our server for a connector this Mac doesn't hold, and serves a keyless one itself", async () => {
    t = setup({ servers: [{ kind: 'connector', id: 'fake_remote', name: 'Fake remote' }] });
    connectFake();
    host = await McpHost.start(t.options);
    expect(host.servers[0]).toMatchObject({ kind: 'connector' });
    await host.close();
    t.store.putConnector('local', { id: 'fake_remote', kind: 'mcp', label: 'Fake remote', ref: remote.url, credentialRef: '', tools: [{ name: 'echo', description: '' }] });
    host = await McpHost.start(t.options);
    expect(host.servers[0]).toMatchObject({ kind: 'local' });
  });

  it('serves an OpenAPI connector\'s operations as the cloud offers them, each call sent from the app with the key, and leaves it out without a way to send', async () => {
    const specUrl = 'https://raw.githubusercontent.com/OAI/learn.openapis.org/main/examples/v3.0/petstore-expanded.yaml';
    const { fetch: specFetch } = fakeFetch({ status: 200, headers: { 'content-type': 'application/yaml' }, file: 'specs/petstore-expanded.yaml' });
    const { operations } = await previewSpec(specUrl, { fetch: specFetch, lookup });
    const imported = importOperations(specUrl, 'PETS', JSON.parse(JSON.stringify(operations.filter((o) => o.name === 'find_pet_by_id'))));
    t = setup({ servers: [{ kind: 'connector', id: imported.connectorId, name: 'Pets' }] });
    t.store.putConnector('local', { id: imported.connectorId, kind: 'openapi', label: 'Pets', ref: specUrl, credentialRef: 'PETS', operations: imported.rows.map((row) => ({ ...row, status: 'active' })) });
    await t.keys.set('local', 'PETS', { api_key: decoys.key }, ['https://petstore.swagger.io']);
    host = await McpHost.start(t.options);
    expect(host.servers).toEqual([]);
    expect(host.skipped).toEqual([{ name: 'Pets', reason: "this Mac app can't call it yet" }]);
    await host.close();

    const { fetch, sent } = fakeFetch({ status: 200, headers: { 'content-type': 'application/json' }, text: '{"id": 7, "name": "Rex"}' });
    host = await McpHost.start({ ...t.options, connectors: { ...t.options.connectors!, fetch: { fetch, lookup: async () => ['93.184.216.34'] } } });
    const cli = await connect(host.servers[0]);
    clients.push(cli);
    expect((await cli.listTools()).tools.map((tool) => tool.name)).toEqual(['find_pet_by_id']);
    expect(textOf(await cli.callTool({ name: 'find_pet_by_id', arguments: { id: 7 } }))).toBe('{\n  "id": 7,\n  "name": "Rex"\n}');
    expect(sent.map((r) => r.url)).toEqual(['https://petstore.swagger.io/v2/pets/7']);
    expect(t.recorded).toEqual([expect.objectContaining({ connector: imported.connectorId, tool: 'find_pet_by_id', status: 'used' })]);
    expect(scan(decoys, { captures: { servers: JSON.stringify(host.servers), recorded: JSON.stringify(t.recorded), log: JSON.stringify(t.log.mock.calls) } })).toEqual([]);
  });
});

describe('a connector on a private network, in a coding run (UA-801)', () => {
  const decoys = plant('nas key');
  let nas: PrivateMcp;
  let t: ReturnType<typeof setup>;
  const hosts: McpHost[] = [];
  const clients: Client[] = [];
  let dropping = false;
  /** While `stalling`, the server takes a request and never answers; its connections are in `stalled` until they close. */
  let stalling = false;
  const stalled = new Set<object>();
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 300 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(check()).toBe(true);
  };
  beforeEach(async () => {
    dropping = false;
    stalling = false;
    nas = await startPrivateMcp({ token: decoys.token, intercept: (req) => {
      if (dropping) req.socket.destroy();
      if (stalling) {
        const { socket } = req;
        stalled.add(socket);
        socket.on('close', () => stalled.delete(socket));
      }
      return dropping || stalling;
    } });
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
    await Promise.all(hosts.splice(0).map((h) => h.close()));
    await nas.close();
    t.cleanup();
  });

  /** The Mac has the connector and its key; `gate` answers for the person. */
  async function withNas(gate: ReturnType<typeof addressGate>, ref = nas.url) {
    t = setup({ servers: [{ kind: 'connector', id: 'nas', name: 'NAS' }] });
    t.options.connectors = { held: t.options.connectors!.held, partition: 'local', remote: nas.remote, addressGate: gate.gate };
    t.store.putConnector('local', { id: 'nas', kind: 'mcp', label: 'NAS', ref, credentialRef: 'NAS_KEY', headers: { Authorization: 'Bearer {{credential.token}}' }, tools: [{ name: 'echo', description: '' }] });
    await t.keys.set('local', 'NAS_KEY', { token: decoys.token });
  }
  const start = async () => {
    const host = await McpHost.start(t.options);
    hosts.push(host);
    return host;
  };
  const call = async (host: McpHost, text: string) => {
    const cli = await connect(host.servers[0]);
    clients.push(cli);
    const result = await cli.callTool({ name: 'echo', arguments: { text } });
    return [result.isError === true, textOf(result)];
  };
  const leftOut = (address: string) => ({
    name: 'NAS', reason: "its address wasn't allowed on this Mac",
    message: { code: 'CONNECTOR_LEFT_OUT_NOT_ALLOWED', params: { name: 'NAS', address }, text: `NAS is left out of this run: ${address} leads to a private address and wasn't allowed on this Mac. Run it again at this Mac and choose Allow.` },
  });

  it('is put to the person before the run starts; allowed always, it works and is asked about no more', async () => {
    const gate = addressGate(['always', 'deny']);
    await withNas(gate);
    const host = await start();
    expect(gate.asked).toEqual([{ name: 'NAS', origin: nas.origin, addresses: [NAS_ADDRESS], credentialRef: 'NAS_KEY', viaProxy: false, internalName: true, changed: false, purpose: 'run' }]);
    expect(nas.headers).toEqual([]);
    expect(await call(host, 'hello')).toEqual([false, 'hello']);
    expect(await call(await start(), 'again')).toEqual([false, 'again']);
    expect(gate.asked).toHaveLength(1);
    expect(new Set(nas.dialed)).toEqual(new Set([NAS_ADDRESS]));
  });

  it.each([['the person denies it', ['deny' as const], true], ['nobody is at this Mac', ['always' as const], false]])('when %s it is left out, says how to allow it, and gets no request and no key', async (_when, answers, attended) => {
    const gate = addressGate(answers, attended);
    await withNas(gate);
    const host = await start();
    expect(host.servers).toEqual([]);
    expect(host.skipped).toEqual([leftOut(nas.origin)]);
    expect(gate.asked).toHaveLength(attended ? 1 : 0);
    expect([nas.dialed, nas.headers]).toEqual([[], []]);
    expect(gate.approvals.list('local')).toEqual([]);
  });

  it('allowed once, it is asked about at most once in the run, a dropped connection included, and again in the next run', async () => {
    const gate = addressGate(['once', 'deny']);
    await withNas(gate);
    const host = await start();
    expect(await call(host, 'one')).toEqual([false, 'one']);
    dropping = true;
    expect(await call(host, 'lost')).toEqual([true, "The call to echo didn't go through (MCP_UNREACHABLE)."]);
    dropping = false;
    expect(await call(host, 'two')).toEqual([false, 'two']);
    expect(gate.asked).toHaveLength(1);
    expect((await start()).skipped).toEqual([leftOut(nas.origin)]);
    expect(gate.asked).toHaveLength(2);
  });

  it('a run that stops, or its host closing, closes its dialog and refuses no other run', async () => {
    const gate = addressGate(['once']);
    await withNas(gate);
    const signals: AbortSignal[] = [];
    const answers: ((answer: 'once') => void)[] = [];
    const slow = new ConnectorAddressGate({ approvals: gate.approvals, keys: keyAddresses(), log: () => undefined, goesUp: () => false, ask: (_request, signal) => new Promise((resolve) => { signals.push(signal); answers.push(resolve); }) });
    t.options.connectors!.addressGate = slow;
    const stopped = new AbortController();
    const first = McpHost.start({ ...t.options, signal: stopped.signal });
    const second = start();
    await until(() => answers.length === 1);
    stopped.abort();
    const left = await first;
    hosts.push(left);
    expect([left.servers, signals[0].aborted]).toEqual([[], true]);
    await until(() => answers.length === 2);
    answers[1]('once');
    expect(await call(await second, 'mine')).toEqual([false, 'mine']);
  });

  it('closing the host ends a call to a server that stalls', async () => {
    const gate = addressGate(['always']);
    await withNas(gate);
    const host = await start();
    stalling = true;
    const calling = call(host, 'x').catch(() => 'gone');
    await until(() => stalled.size > 0);
    await host.close();
    await calling;
    await until(() => stalled.size === 0);
  });

  it('opens nothing after an approval that came when the host had closed', async () => {
    await withNas(addressGate());
    const waiting: ((allowed: boolean) => void)[] = [];
    let first = true;
    // Allowed as the run starts through a proxy app; the name then leads into the network, which is asked about anew.
    t.options.connectors!.addressGate = { allow: () => (first ? Promise.resolve(!(first = false)) : new Promise((resolve) => waiting.push(resolve))) };
    nas.resolvesTo(['198.18.0.5']);
    const host = await start();
    nas.resolvesTo([NAS_ADDRESS]);
    const calling = call(host, 'x').catch(() => 'gone');
    await until(() => waiting.length === 1);
    await host.close();
    waiting[0](true);
    await calling;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(nas.dialed).toEqual([]);
  });

  it('says in no log line where the server is, whatever went wrong there', async () => {
    const lines: string[] = [];
    const gate = addressGate(['always']);
    await withNas(gate);
    t.options.log = (event, fields) => void lines.push(`${event} ${JSON.stringify(fields ?? {})}`);
    const host = await start();
    await call(host, 'x');
    dropping = true;
    await call(host, 'lost');
    dropping = false;
    nas.resolvesTo(['169.254.169.254']);
    await call(host, 'y');
    await call(host, 'z');
    await start();
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.join('\n')).not.toMatch(/arpa|192\.168|169\.254|https|NAS_KEY/);
  });

  it('asks again when the address changed since, saying so, and what was allowed before is gone', async () => {
    const gate = addressGate(['always', 'deny']);
    await withNas(gate);
    await start();
    const moved = nas.url.replace('/mcp', '/other');
    t.store.putConnector('local', { id: 'nas', kind: 'mcp', label: 'NAS', ref: moved, credentialRef: 'NAS_KEY', headers: {}, tools: [{ name: 'echo', description: '' }] });
    await start();
    // Another path on the same server is the same address.
    expect(gate.asked).toHaveLength(1);
    t.store.putConnector('local', { id: 'nas', kind: 'mcp', label: 'NAS', ref: `https://${NAS}:1/mcp`, credentialRef: 'NAS_KEY', headers: {}, tools: [{ name: 'echo', description: '' }] });
    expect((await start()).skipped).toEqual([leftOut(`https://${NAS}:1`)]);
    expect(gate.asked[1]).toMatchObject({ origin: `https://${NAS}:1`, changed: true });
    expect(gate.approvals.list('local')).toEqual([]);
  });

  it('checks each new connection again: a name that leads elsewhere by then is not followed there', async () => {
    const gate = addressGate(['always']);
    await withNas(gate);
    const host = await start();
    nas.resolvesTo(['169.254.169.254']);
    expect(await call(host, 'x')).toEqual([true, `The call to echo didn't go through: Host '${NAS}' resolves to a non-public address and cannot be called`]);
    expect(t.recorded).toEqual([expect.objectContaining({ status: 'failed', code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC' })]);
    expect(nas.dialed).toEqual([]);
  });

  it('behind a proxy app that answers every name with an address of its own, it is asked about once and works on, each run at the address given then', async () => {
    const gate = addressGate(['always', 'deny']);
    await withNas(gate);
    nas.resolvesTo(['198.18.0.5']);
    expect(await call(await start(), 'one')).toEqual([false, 'one']);
    expect(gate.asked).toEqual([expect.objectContaining({ origin: nas.origin, addresses: ['198.18.0.5'], viaProxy: true })]);
    expect(new Set(nas.dialed)).toEqual(new Set(['198.18.0.5']));
    nas.dialed.length = 0;
    nas.resolvesTo(['198.18.7.9']);
    expect(await call(await start(), 'two')).toEqual([false, 'two']);
    expect(new Set(nas.dialed)).toEqual(new Set(['198.18.7.9']));
    expect(gate.asked).toHaveLength(1);
    // The proxy off and the name on the person's own network: that was not what they allowed.
    nas.resolvesTo([NAS_ADDRESS]);
    expect((await start()).skipped).toEqual([leftOut(nas.origin)]);
    expect(gate.asked[1]).toMatchObject({ addresses: [NAS_ADDRESS], viaProxy: false, internalName: true, changed: true });
  });

  it('allowed once through a proxy app, a run asks again when the name then leads into the network', async () => {
    const gate = addressGate(['once', 'deny']);
    await withNas(gate);
    nas.resolvesTo(['198.18.0.5']);
    const host = await start();
    nas.resolvesTo([NAS_ADDRESS]);
    expect((await call(host, 'x'))[0]).toBe(true);
    expect(gate.asked.map((a) => a.viaProxy)).toEqual([true, false]);
    expect(nas.dialed).toEqual([]);
  });

  it('one that leads to an address no connector may use is left out and nobody is asked, allowed before or not', async () => {
    const gate = addressGate(['always']);
    await withNas(gate, 'https://127.0.0.1:8443/mcp');
    gate.approvals.approve('local', 'nas', { origin: 'https://127.0.0.1:8443', credentialRef: 'NAS_KEY' }, false);
    expect((await start()).skipped).toEqual([expect.objectContaining({
      message: { code: 'CONNECTOR_LEFT_OUT_REFUSED', params: { name: 'NAS', address: 'https://127.0.0.1:8443' }, text: 'NAS is left out of this run: https://127.0.0.1:8443 leads to an address a connector on this Mac may not use.' },
    })]);
    expect(gate.asked).toEqual([]);
  });

  it('a server that is away when the run starts is not left out: its calls say so', async () => {
    const gate = addressGate(['always']);
    await withNas(gate, 'https://away.home.arpa/mcp');
    const host = await start();
    expect(host.skipped).toEqual([]);
    expect(await call(host, 'x')).toEqual([true, "The call to echo didn't go through: Could not resolve host 'away.home.arpa'"]);
    expect(gate.asked).toEqual([]);
  });
});

describe("a connector's key, in a coding run (UA-663)", () => {
  const decoys = plant('connector key');
  let remote: Awaited<ReturnType<typeof startFakeMcpHttp>>;
  let other: Awaited<ReturnType<typeof startFakeMcpHttp>>;
  let t: ReturnType<typeof setup>;
  const hosts: McpHost[] = [];
  const clients: Client[] = [];
  const originOf = (server: { url: string }) => new URL(server.url).origin;
  beforeEach(async () => {
    [remote, other] = [await startFakeMcpHttp({ token: decoys.token }), await startFakeMcpHttp()];
    t = setup({ servers: [{ kind: 'connector', id: 'wiki', name: 'Wiki' }] });
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
    await Promise.all(hosts.splice(0).map((h) => h.close()));
    await Promise.all([remote.close(), other.close()]);
    t.cleanup();
  });

  const wiki = (ref: string, partition = 'local', id = 'wiki', credentialRef = 'WIKI') => t.store.putConnector(partition, {
    id, kind: 'mcp', label: 'Wiki', ref, credentialRef, headers: { Authorization: 'Bearer {{credential.token}}' }, tools: [{ name: 'echo', description: '' }],
  });
  const asks = (answers: Parameters<typeof addressGate>[0], attended = true) => {
    const gate = addressGate(answers, attended, t.keys);
    t.options.connectors!.addressGate = gate.gate;
    return gate;
  };
  const start = async () => {
    const host = await McpHost.start(t.options);
    hosts.push(host);
    return host;
  };
  const call = async (host: McpHost, text: string) => {
    const cli = await connect(host.servers[0]);
    clients.push(cli);
    const result = await cli.callTool({ name: 'echo', arguments: { text } });
    return [result.isError === true, textOf(result)];
  };
  const leftOut = (address: string) => ({
    name: 'Wiki', reason: "its key wasn't allowed to go to its address on this Mac",
    message: { code: 'CONNECTOR_LEFT_OUT_KEY_NOT_ALLOWED', params: { name: 'Wiki', address }, text: `Wiki is left out of this run: sending its key to ${address} wasn't allowed on this Mac. Run it again at this Mac and choose Allow.` },
  });

  it('goes to an address the person gave it to, and nobody is asked', async () => {
    const gate = asks(['deny']);
    wiki(remote.url);
    await t.keys.set('local', 'WIKI', { token: decoys.token }, [originOf(remote)]);
    expect(await call(await start(), 'hello')).toEqual([false, 'hello']);
    expect(gate.asked).toEqual([]);
  });

  it.each([['they deny it', ['deny' as const], true], ['nobody is at this Mac', ['always' as const], false]])('to any other address only after they allow it: when %s the connector is left out, says how to allow it, and its server hears nothing', async (_when, answers, attended) => {
    const gate = asks(answers, attended);
    wiki(remote.url);
    await t.keys.set('local', 'WIKI', { token: decoys.token });
    const host = await start();
    expect([host.servers, host.skipped]).toEqual([[], [leftOut(originOf(remote))]]);
    expect(gate.asked).toHaveLength(attended ? 1 : 0);
    expect(remote.headers).toEqual([]);
  });

  it('allowed always once, it is asked about no more', async () => {
    const gate = asks(['always', 'deny']);
    wiki(remote.url);
    await t.keys.set('local', 'WIKI', { token: decoys.token });
    expect(await call(await start(), 'one')).toEqual([false, 'one']);
    expect(await call(await start(), 'two')).toEqual([false, 'two']);
    expect(gate.asked).toEqual([expect.objectContaining({ name: 'Wiki', origin: originOf(remote), credentialRef: 'WIKI', isPublic: true, purpose: 'run' })]);
  });

  it('never goes where a sync led the connector since, nor to a second connector that names the same key, unasked', async () => {
    const gate = asks(['deny']);
    wiki(remote.url);
    await t.keys.set('local', 'WIKI', { token: decoys.token }, [originOf(remote)]);
    wiki(other.url);
    expect((await start()).skipped).toEqual([leftOut(originOf(other))]);
    wiki(remote.url);
    wiki(other.url, 'local', 'wiki_2');
    t.options.servers = [{ kind: 'connector', id: 'wiki_2', name: 'Wiki' }];
    expect((await start()).skipped).toEqual([leftOut(originOf(other))]);
    expect(gate.asked.map((asked) => asked.origin)).toEqual([originOf(other), originOf(other)]);
    expect(other.headers).toEqual([]);
  });

  it("another account's connector of the same name, address and key gets neither the key nor a question", async () => {
    const gate = asks(['always']);
    wiki(remote.url);
    wiki(remote.url, 'cus_2');
    await t.keys.set('local', 'WIKI', { token: decoys.token }, [originOf(remote)]);
    t.options.connectors!.partition = 'cus_2';
    // This Mac has no key of that account: the run calls the connector through our server.
    expect((await start()).servers[0]).toMatchObject({ kind: 'connector' });
    expect([gate.asked, remote.headers]).toEqual([[], []]);
  });

  it('that is replaced while the run goes on is asked about as the new one, and not sent when that is denied', async () => {
    const gate = asks(['once', 'deny']);
    wiki(remote.url);
    await t.keys.set('local', 'WIKI', { token: 'the one before' });
    const host = await start();
    await t.keys.set('local', 'WIKI', { token: decoys.token });
    expect(await call(host, 'x')).toEqual([true, `The call to echo didn't go through: The connector's key wasn't sent to ${originOf(remote)}, because that wasn't allowed on this Mac. Try again, and choose Allow in the window the Mac app opens.`]);
    expect(gate.asked).toHaveLength(2);
    expect(remote.headers).toEqual([]);
  });

  it.each([
    ['replaced', () => t.keys.set('local', 'WIKI', { token: decoys.token })], ['removed', () => t.keys.delete('local', 'WIKI')],
  ])('that is %s while the question about it is open is not sent on that answer, and neither is the one that takes its place', async (_how, change) => {
    wiki(remote.url);
    await t.keys.set('local', 'WIKI', { token: 'the first one' });
    let asked = 0;
    t.options.connectors!.addressGate = {
      allow: async () => {
        asked += 1;
        if (asked === 2) await change();
        return true;
      },
    };
    const host = await start();
    await t.keys.set('local', 'WIKI', { token: 'the one before' });
    expect(await call(host, 'x')).toEqual([true, "Wiki's key isn't on this Mac."]);
    expect([asked, remote.headers]).toEqual([2, []]);
  });
});

describe("an API connector's key, in a coding run (UA-663)", () => {
  const decoys = plant('api key');
  const op = (name: string, url: string) => ({
    name, description: name, parameters: { type: 'object', properties: {} }, status: 'active' as const, credentialRef: 'API',
    request: { method: 'GET', url, headers: { Authorization: 'Bearer {{credential.token}}' }, query: {}, body: null, bodyType: 'json' },
  });
  let t: ReturnType<typeof setup>;
  const hosts: McpHost[] = [];
  const clients: Client[] = [];
  beforeEach(() => { t = setup({ servers: [{ kind: 'connector', id: 'api', name: 'API' }] }); });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
    await Promise.all(hosts.splice(0).map((h) => h.close()));
    t.cleanup();
  });

  it('is asked about for each origin its operations call, and goes to none that was denied', async () => {
    const { fetch, sent } = fakeFetch({ status: 200, headers: { 'content-type': 'application/json' }, text: '{"ok": true}' });
    t.store.putConnector('local', { id: 'api', kind: 'openapi', label: 'API', ref: 'https://docs.example.com/openapi.json', credentialRef: 'API', operations: [op('items', 'https://api.example.com/items'), op('files', 'https://files.example.net/files')] });
    await t.keys.set('local', 'API', { token: decoys.token }, ['https://api.example.com']);
    const run = async (answer: 'deny' | 'once') => {
      const gate = addressGate([answer], true, t.keys);
      t.options.connectors = { ...t.options.connectors!, addressGate: gate.gate, fetch: { fetch, lookup: async () => ['93.184.216.34'] } };
      const host = await McpHost.start(t.options);
      hosts.push(host);
      sent.length = 0;
      const results: unknown[] = [];
      if (host.servers.length) {
        const cli = await connect(host.servers[0]);
        clients.push(cli);
        for (const name of ['items', 'files']) {
          const result = await cli.callTool({ name, arguments: {} });
          results.push(result.isError === true ? textOf(result) : 'sent');
        }
      }
      return { asked: gate.asked.map((asked) => asked.origin), results, skipped: host.skipped.map((one) => one.message), sent: sent.map((r) => r.url) };
    };
    const refused = "The call to files didn't go through: The connector's key wasn't sent to https://files.example.net, because that wasn't allowed on this Mac. Try again, and choose Allow in the window the Mac app opens.";
    expect(await run('deny')).toEqual({ asked: ['https://files.example.net'], results: ['sent', refused], skipped: [], sent: ['https://api.example.com/items'] });
    expect(await run('once')).toEqual({ asked: ['https://files.example.net'], results: ['sent', 'sent'], skipped: [], sent: ['https://api.example.com/items', 'https://files.example.net/files'] });
    // With no address left that may get the key it is no use to the run.
    await t.keys.set('local', 'API', { token: decoys.token });
    expect(await run('deny')).toMatchObject({ asked: ['https://api.example.com', 'https://files.example.net'], results: [], sent: [], skipped: [{ code: 'CONNECTOR_LEFT_OUT_KEY_NOT_ALLOWED', params: { name: 'API', address: 'https://api.example.com' } }] });
  });
});

describe("an API connector's key that changes, in a coding run (UA-663)", () => {
  it('while the question about it is open: neither it nor the one that takes its place is sent on that answer', async () => {
    const t = setup({ servers: [{ kind: 'connector', id: 'api', name: 'API' }] });
    const { fetch, sent } = fakeFetch({ status: 200, headers: { 'content-type': 'application/json' }, text: '{"ok": true}' });
    t.store.putConnector('local', { id: 'api', kind: 'openapi', label: 'API', ref: 'https://docs.example.com/openapi.json', credentialRef: 'API', operations: [{
      name: 'items', description: 'items', parameters: { type: 'object', properties: {} }, status: 'active', credentialRef: 'API',
      request: { method: 'GET', url: 'https://api.example.com/items', headers: { Authorization: 'Bearer {{credential.token}}' }, query: {}, body: null, bodyType: 'json' },
    }] });
    await t.keys.set('local', 'API', { token: 'the first one' });
    let asked = 0;
    t.options.connectors = { ...t.options.connectors!, fetch: { fetch, lookup: async () => ['93.184.216.34'] }, addressGate: {
      allow: async () => {
        asked += 1;
        if (asked === 2) await t.keys.set('local', 'API', { token: 'the one after' });
        return true;
      },
    } };
    const host = await McpHost.start(t.options);
    const cli = await connect(host.servers[0]);
    try {
      await t.keys.set('local', 'API', { token: 'the one before' });
      const result = await cli.callTool({ name: 'items', arguments: {} });
      expect([result.isError, textOf(result), asked, sent]).toEqual([true, "API's key isn't on this Mac.", 2, []]);
      expect((await cli.callTool({ name: 'items', arguments: {} })).isError).not.toBe(true);
      expect(sent).toHaveLength(1);
    } finally {
      await cli.close();
      await host.close();
      t.cleanup();
    }
  });
});

describe("a Mac-run server's keys at each level, for every coding agent (UA-571)", () => {
  const cases = [createClaudeCodeAdapter({ isPackaged: true }), createCodexAdapter({ isPackaged: true }), createOpenCodeAdapter({ isPackaged: true })]
    .flatMap((adapter) => PERMISSION_LEVELS.map((level) => [adapter.name, level, adapter.serverSecretsReadableAt ?? []] as const));

  it.each(cases)('%s at %s: a server with secrets runs only where commands can\'t read them; one without always runs', async (_cli, level, readableAt) => {
    const t = setup({ servers: [withSecret, noSecret], level, secretsReadableAt: readableAt });
    await t.secrets.set('lms_1', 'FAKE_TOKEN', 'tok_level_check');
    const host = await McpHost.start(t.options);
    try {
      const readable = readableAt.includes(level);
      expect(host.servers.map((s) => s.name)).toEqual(readable ? ['plain-local'] : ['fake-local', 'plain-local']);
      expect(host.skipped).toEqual(readable ? [{
        name: 'Fake local', reason: 'at this level, commands could read its key',
        message: { code: 'LOCAL_MCP_SERVER_KEY_READABLE', params: { name: 'Fake local' }, text: 'Fake local is left out of this run: at this level, commands could read its key.' },
      }] : []);
      expect(t.options.askSecret).not.toHaveBeenCalled();
    } finally {
      await host.close();
      t.cleanup();
    }
  });

  it('holds the levels each coding agent declares', () => {
    expect(cases.filter(([, level, readableAt]) => readableAt.includes(level)).map(([cli, level]) => `${cli} ${level}`)).toEqual(['Claude Code edit_and_run', 'Codex read', 'Codex edit_and_run']);
    expect(leftOutText('LOCAL_MCP_SERVER_KEY_READABLE', { name: 'Browser' })).toBe('Browser is left out of this run: at this level, commands could read its key.');
  });
});
