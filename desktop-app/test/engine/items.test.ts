import { HeldConnectors } from '../../src/connectors/held';
import { EngineItems, storeItems, SwitchedItems } from '../../src/engine/items';
import { jobFrom, localMcpPort } from '../../src/engine/ports';
import { LocalServerGate } from '../../src/runner/mcp-bridge/localApproval';
import { TooLongToShow } from '../../src/runner/mcp-bridge/questions';
import { answeringGate } from '../helpers/localServerGate';
import type { EngineReply, EngineRequest } from '../../src/engine/unixHttp';
import { MemoryVault } from '../../src/runner/secrets';
import { connectorKeys } from '../helpers/connectorKeys';
import { tempStore } from '../facade/handlers/fakeRequest';

/** What the item layer answers for partition `local` (routes/connectors.py, mcp_servers.py, coding_preferences.py). */
const ANSWERS: Record<string, unknown> = {
  '/api/v1/connectors': { connectors: [
    { id: 'linear', kind: 'mcp', label: 'Linear', ref: 'https://mcp.linear.example/sse', credentialRef: 'linear_key', connectedAt: '2026-12-01T00:00:00Z' },
    { id: 'pets-example', kind: 'openapi', label: 'Pets', ref: 'https://pets.example/openapi.json', credentialRef: '', connectedAt: '2026-12-02T00:00:00Z' },
    { id: 'files', kind: 'local', label: 'files' },
  ] },
  '/api/v1/tools': { tools: [
    { name: 'linear', provider: 'mcp', request: JSON.stringify({ url: 'https://mcp.linear.example/sse', headers: { Authorization: 'Bearer {{credential.linear_key}}' } }), discoveredTools: JSON.stringify([{ name: 'list_issues', description: 'Lists' }]) },
    { name: 'listPets', provider: 'http', origin: 'openapi', originRef: 'https://pets.example/openapi.json', request: JSON.stringify({ url: 'https://api.pets.example/pets', method: 'GET' }) },
  ] },
  '/api/v1/local-mcp-servers': { servers: [{ id: 'files', name: 'files', command: 'npx', args: ['-y', 'server-files'], secretNames: ['TOKEN'], tools: [{ name: 'read_file', description: null }], macs: [] }] },
  '/api/v1/coding-preferences': { preferences: [{ scope: 'chat', id: 'c1', level: 'edit', mcpServers: [{ kind: 'local', id: 'files' }, { kind: 'connector', id: 'linear' }] }] },
  '/api/v1/search?q=pnpm%20or%20npm&types=memory&limit=3': { results: [
    { type: 'memory', key: 'MEM#1', title: 'Builds the app with pnpm.', snippet: 'tools', createdAt: '2026-12-20T10:00:00Z', match: 'keyword' },
    { type: 'conversation', key: 'c1', title: 'Not a memory' },
    { type: 'memory', key: 'MEM#2', title: 'Prefers short answers.', snippet: 'episodic', createdAt: null },
  ] },
  '/api/v1/memories/MEM%231': { memory: { memoryId: 'MEM#1', text: 'Builds the app with pnpm.', category: 'tools', kind: 'CORE', createdAt: '2026-12-20T10:00:00Z' } },
  '/api/v1/memories/MEM%233': { memory: { memoryId: 'MEM#3', text: 'Lives in Porto.', category: null, kind: 'EPISODIC', createdAt: '2026-12-21T10:00:00Z' } },
};

function fakeEngine() {
  const seen: EngineRequest[] = [];
  let up = true;
  const request = async (req: EngineRequest): Promise<EngineReply> => {
    seen.push(req);
    if (!up) throw new Error('The engine is not running.');
    if (req.method === 'PUT') return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ ...JSON.parse(String(req.body)), setBy: 'local', setAt: 'now' })) };
    const answer = ANSWERS[req.path];
    return { status: answer ? 200 : 404, headers: {}, body: Buffer.from(JSON.stringify(answer ?? { code: 'ENGINE_ROUTE_UNKNOWN' })) };
  };
  return { seen, request, down: () => { up = false; } };
}

describe('the engine as the runs\' item source (UA-613, UA-614)', () => {
  it('reads which connector keys the cloud has with an account\'s connectors, and does without where it can\'t (UA-890)', async () => {
    const path = '/engine/partitions/cus%2F1/connector-keys';
    const said: Record<string, unknown> = { [path]: { connectorKeys: { GITHUB: '2026-12-28T09:15:02.5Z', EMPTY: '', NONE: null } } };
    const items = new EngineItems(async (request) => {
      const answer = said[request.path] ?? ANSWERS[request.path];
      return { status: answer ? 200 : 503, headers: {}, body: Buffer.from(JSON.stringify(answer ?? { code: 'ENGINE_STARTING' })) };
    });
    expect(items.cloudKeys('cus/1')).toBeNull();
    await items.load('cus/1');
    expect(items.cloudKeys('cus/1')).toEqual(new Map([['GITHUB', '2026-12-28T09:15:02.5Z']]));
    said[path] = { connectorKeys: {} };
    await items.load('cus/1');
    expect(items.cloudKeys('cus/1')).toEqual(new Map());
    for (const unknown of [{ connectorKeys: null }, undefined]) {
      said[path] = unknown;
      await items.load('cus/1');
      expect([items.cloudKeys('cus/1'), items.connectors('cus/1').length]).toEqual([null, 2]);
    }
  });

  it('reads the connectors, Mac-run servers and saved levels as the app, for the partition', async () => {
    const engine = fakeEngine();
    const items = new EngineItems(engine.request);
    expect(items.localServer('local', 'files')).toBeNull();
    await items.load('local');
    expect(engine.seen.map((r) => [r.path, r.partition, JSON.parse(r.headers!['x-identity']).mode])).toEqual([
      ['/api/v1/connectors', 'local', 'local'], ['/api/v1/tools', 'local', 'local'], ['/api/v1/local-mcp-servers', 'local', 'local'], ['/api/v1/coding-preferences', 'local', 'local'],
    ]);
    expect(items.connector('local', 'linear')).toMatchObject({ kind: 'mcp', ref: 'https://mcp.linear.example/sse', credentialRef: 'linear_key', headers: { Authorization: 'Bearer {{credential.linear_key}}' }, tools: [{ name: 'list_issues' }] });
    expect(items.connector('local', 'pets-example')).toMatchObject({ kind: 'openapi', operations: [{ name: 'listPets' }] });
    expect(items.localServer('local', 'files')).toMatchObject({ command: 'npx', secretNames: ['TOKEN'], askBeforeAgentUse: true });
    expect(items.resolvePreference('local', { conversationId: 'c1' })).toMatchObject({ level: 'edit', source: 'chat' });
    expect(items.connector('cus_1', 'linear')).toBeNull();
    expect(items.cloudKeys('local')).toBeNull();
  });

  it('a job takes its level and servers from the engine, and a connector only while the vault holds its key', async () => {
    const engine = fakeEngine();
    const items = new EngineItems(engine.request);
    await items.load('local');
    const t = tempStore();
    try {
      const keys = connectorKeys(new MemoryVault());
      const held = new HeldConnectors(items, keys);
      const body = { runId: 'r1', nodeId: 'n1', prompt: 'Fix it.', settings: { agent: 'codex', workspace: 'site' }, preferences: { conversationId: 'c1' } };
      expect(jobFrom(body, 'local', { store: t.store, items, connectors: held })!.preferences).toMatchObject({ level: 'edit', mcpServers: [{ kind: 'local', id: 'files', command: 'npx' }] });
      await keys.set('local', 'linear_key', { api_key: 'k' });
      expect((jobFrom(body, 'local', { store: t.store, items, connectors: held })!.preferences!.mcpServers ?? []).map((s) => s.id)).toEqual(['files', 'linear']);
      // The Build store has none of it.
      expect(jobFrom(body, 'local', { store: t.store, connectors: new HeldConnectors(t.store, keys) })!.preferences).toMatchObject({ level: null, mcpServers: [] });
    } finally {
      t.cleanup();
    }
  });

  it('reads the version of an instruction a run was picked with, and none for one the partition has not', async () => {
    const path = '/api/v1/instruction/version?instructionId=INS-1&version=2';
    const items = new EngineItems(async (request) => request.path === path
      ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id: 'INS-1', version: 2, name: 'Reviewer', instruction: 'Cite every source.' })) }
      : { status: 404, headers: {}, body: Buffer.from(JSON.stringify({ code: 'INSTRUCTION_VERSION_NOT_FOUND' })) });
    expect(await items.instruction('local', 'INS-1', '2')).toEqual({ id: 'INS-1', name: 'Reviewer', version: '2', text: 'Cite every source.' });
    expect(await items.instruction('local', 'INS-1', '9')).toBeNull();
  });

  it('the MCP port calls the engine\'s Mac-run servers, loading them first', async () => {
    const engine = fakeEngine();
    const called: string[] = [];
    const port = localMcpPort({ items: new EngineItems(engine.request), secrets: { get: async () => 'tok', has: async () => true, set: async () => undefined, delete: async () => undefined } as never, env: async () => ({}), gate: answeringGate().gate, call: async (approved, env, tool) => { called.push(`${approved.server.id}:${tool}:${env.TOKEN}`); return { content: [], isError: false }; } });
    await port.call('local', 'files', 'read_file', {});
    expect(called).toEqual(['files:read_file:tok']);
    // Allowed, but by then the sidecar no longer waited: the tool isn't run.
    const left = new AbortController();
    left.abort();
    await expect(port.call('local', 'files', 'read_file', {}, { caller: left.signal })).rejects.toThrow();
    expect(called).toHaveLength(1);
  });

  it.each(['once', 'always'] as const)('an agent that gave up on a call takes its question back, open or waiting; an Allow (%s) that comes then starts nothing and is not kept', async (answer) => {
    const called: string[] = [];
    let give: (answer: 'once' | 'always') => void = () => undefined;
    const late = answeringGate(new Promise((resolve) => { give = resolve; }));
    const port = localMcpPort({
      items: new EngineItems(fakeEngine().request), secrets: { get: async () => 'tok', has: async () => true, set: async () => undefined, delete: async () => undefined } as never,
      env: async () => ({}), gate: late.gate, call: async (_approved, _env, tool) => { called.push(tool); return { content: [], isError: false }; },
    });
    const [open, waiting] = [new AbortController(), new AbortController()];
    const calls = [open, waiting].map(({ signal }) => port.call('local', 'files', 'read_file', {}, { caller: signal }).then(() => 'ran', () => 'given up'));
    while (!late.asked.length) await new Promise((resolve) => setImmediate(resolve));
    waiting.abort();
    expect(await calls[1]).toBe('given up');
    expect(late.closed.map((signal) => signal.aborted)).toEqual([false]);
    open.abort();
    expect(await calls[0]).toBe('given up');
    expect(late.closed.map((signal) => signal.aborted)).toEqual([true]);
    give(answer);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(called).toEqual([]);
    expect(late.asked).toHaveLength(1);
    expect(late.approvals.list()).toEqual([]);
    // Not even once: the next call is asked about.
    const next = new AbortController();
    const again = port.call('local', 'files', 'read_file', {}, { caller: next.signal }).then(() => 'ran', () => 'given up');
    await again;
    expect(late.asked).toHaveLength(2);
    expect(called).toEqual(['read_file']);
  });

  it("an agent's call to a Mac-run server whose command line isn't allowed on this Mac starts nothing and reads no secret (UA-681)", async () => {
    const engine = fakeEngine();
    const called: string[] = [];
    const read: string[] = [];
    const refusing = answeringGate('deny');
    const port = localMcpPort({
      items: new EngineItems(engine.request),
      secrets: { get: async (id: string, name: string) => { read.push(`${id}/${name}`); return 'tok'; }, has: async () => true, set: async () => undefined, delete: async () => undefined } as never,
      env: async () => ({}), gate: refusing.gate,
      call: async (approved, _env, tool) => { called.push(`${approved.server.id}:${tool}`); return { content: [], isError: false }; },
    });
    const by = { agentName: 'Site fixer', stepName: null };
    const text = /^The person at this Mac chose Deny for files, so they aren't asked about it again until \d{1,2}[:.]\d{2}.*\. They can choose "Ask again" in Settings › Connectors on this Mac before then\.$/;
    expect(await port.call('local', 'files', 'read_file', {}, { by })).toEqual({ isError: true, content: [{ type: 'text', text: expect.stringMatching(text) }] });
    expect(await port.call('local', 'files', 'read_file', {})).toEqual({ isError: true, content: [{ type: 'text', text: expect.stringMatching(text) }] });
    expect(refusing.asked).toEqual([expect.objectContaining({ serverId: 'files', purpose: 'agent', by })]);
    expect(called).toEqual([]);
    expect(read).toEqual([]);
  });

  it("an agent's call hears why it was refused: nobody answered, or a command line too long to show", async () => {
    const answers: (() => Promise<null>)[] = [async () => null, async () => { throw new TooLongToShow(); }];
    const gate = new LocalServerGate({ approvals: answeringGate().approvals, ask: () => answers.shift()!(), log: () => undefined });
    const port = localMcpPort({
      items: new EngineItems(fakeEngine().request), secrets: { get: async () => 'tok' } as never, env: async () => ({}), gate,
      call: async () => ({ content: [], isError: false }),
    });
    const said = async () => ((await port.call('local', 'files', 'read_file', {}))!.content[0] as { text: string }).text;
    expect([await said(), await said()]).toEqual(["files wasn't allowed to start on this Mac.", "The command line of files is too long to show, so it can't be allowed on this Mac."]);
    expect(answers).toHaveLength(0);
  });

  it('reads the partition\'s learned memories as asked, as the Build store has none (UA-619)', async () => {
    const engine = fakeEngine();
    const items = new EngineItems(engine.request);
    expect(await items.memories('local', 'pnpm or npm', 3)).toEqual([
      { id: 'MEM#1', text: 'Builds the app with pnpm.', about: 'tools', createdAt: '2026-12-20T10:00:00Z' },
      { id: 'MEM#2', text: 'Prefers short answers.', about: 'episodic', createdAt: null },
    ]);
    expect(engine.seen.map((r) => [r.path, r.partition])).toEqual([['/api/v1/search?q=pnpm%20or%20npm&types=memory&limit=3', 'local']]);
    expect(await items.memory('local', 'MEM#1')).toEqual({ id: 'MEM#1', text: 'Builds the app with pnpm.', about: 'tools', createdAt: '2026-12-20T10:00:00Z' });
    expect(await items.memory('local', 'MEM#3')).toMatchObject({ about: 'episodic' });
    expect(await items.memory('local', 'MEM#9')).toBeNull();
    engine.down();
    await expect(items.memories('local', 'pnpm or npm', 3)).rejects.toThrow();
    const refusing = new EngineItems(async () => ({ status: 502, headers: {}, body: Buffer.from('{"code":"SEARCH_UNAVAILABLE"}') }));
    await expect(refusing.memories('local', 'pnpm or npm', 3)).rejects.toThrow('could not be searched');
    const t = tempStore();
    try {
      const switched = new SwitchedItems(storeItems(t.store));
      expect(await switched.memories('local', 'pnpm', 5)).toEqual([]);
      expect(await switched.memory('local', 'MEM#1')).toBeNull();
      switched.use(new EngineItems(fakeEngine().request));
      expect((await switched.memory('local', 'MEM#1'))?.text).toBe('Builds the app with pnpm.');
    } finally {
      t.cleanup();
    }
  });

  it("names a partition's connectors as they are now, one that can't be called among them, and says so while it can't tell (UA-663)", async () => {
    const engine = fakeEngine();
    const pets = (ANSWERS['/api/v1/connectors'] as { connectors: { id: string }[] }).connectors.find((c) => c.id === 'pets-example')!;
    const broken = { ...pets, id: 'broken', credentialRef: 'BROKEN_KEY', ref: 'https://broken.example/openapi.json' };
    const listed = { connectors: [pets] };
    let reads = 0;
    const items = new EngineItems(async (request) => {
      const reply = await engine.request(request);
      if (request.path !== '/api/v1/connectors') return reply;
      reads += 1;
      return { ...reply, body: Buffer.from(JSON.stringify(listed)) };
    });
    // A read that runs may have begun before the last change: it is waited for, and another one made.
    const running = items.load('local');
    listed.connectors = [pets, broken];
    expect((await items.connectorsNow('local'))?.map((c) => [c.id, c.credentialRef])).toEqual([['pets-example', ''], ['broken', 'BROKEN_KEY']]);
    await running;
    expect([reads, items.connectors('local').map((c) => c.id)]).toEqual([2, ['pets-example']]);
    engine.down();
    expect(await items.connectorsNow('local')).toBeNull();
    expect(items.connector('local', 'pets-example')).not.toBeNull();
  });

  it('keeps what it read last while the sidecar is down, saves a level through it, and switches from the Build store', async () => {
    const engine = fakeEngine();
    const items = new EngineItems(engine.request);
    await items.load('local');
    engine.down();
    await items.load('local');
    expect(items.localServer('local', 'files')).not.toBeNull();
    const t = tempStore();
    try {
      const switched = new SwitchedItems(storeItems(t.store));
      expect(switched.localServer('local', 'files')).toBeNull();
      switched.use(items);
      expect(switched.localServer('local', 'files')?.id).toBe('files');
      const up = fakeEngine();
      const saving = new EngineItems(up.request);
      expect(await saving.savePreference('local', { scope: 'chat', id: 'c2', level: 'read' })).toMatchObject({ scope: 'chat', id: 'c2', level: 'read', setBy: 'local' });
      expect(up.seen[0]).toMatchObject({ method: 'PUT', path: '/api/v1/coding-preferences/chat/c2' });
    } finally {
      t.cleanup();
    }
  });
});
