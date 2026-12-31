import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { feedAgentData } from '../../src/agent-data/searchFeed';
import { AgentDataStore } from '../../src/agent-data/store';
import { EngineCaller, EngineSearch, searchCounters } from '../../src/engine/search';
import { EngineLink, relayHandler, ROUTE_UNKNOWN } from '../../src/facade/relay';
import type { EngineRequest } from '../../src/engine/unixHttp';
import { fakeRequest } from '../facade/handlers/fakeRequest';
import { FakeEngineSearch } from '../helpers/fakeEngineSearch';

/** A sidecar that answers each path with what `answers` says, and records the requests. */
function fakeEngine(answers: Record<string, (request: EngineRequest) => unknown>) {
  const requests: EngineRequest[] = [];
  const caller: EngineCaller = {
    async request(request) {
      requests.push(request);
      const key = `${request.method} ${request.path.split('?')[0]}`;
      const answer = answers[key];
      if (!answer) return { status: 404, headers: {}, body: Buffer.from('{"code":"ENGINE_ROUTE_UNKNOWN"}') };
      return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(answer(request))) };
    },
  };
  return { caller, requests };
}

const SIDECAR_STATUS = (pausedBy: string[] = []) => ({
  phase: 'embedding', pausedBy,
  chunks: { indexed: 7, total: 10, byKind: { turn: { indexed: 4, total: 5 }, note: { indexed: 1, total: 1 }, message: { indexed: 1, total: 2 }, memory: { indexed: 1, total: 2 } } },
  model: { id: 'granite-embedding-small-english-r2', dims: 384, ready: true },
  progress: { done: 7, total: 10, ratePerMinute: 1400, etaSeconds: 1 }, lastIndexedAt: null, lastError: null,
});

const MODEL = { id: 'granite-embedding-small-english-r2', dims: 384, maxTokens: 8192, documentPrefix: '', queryPrefix: '', pooling: 'cls' as const, dir: '/m', origin: 'bundled' as const, variant: 'int8', license: null, sizeBytes: 52_000_000 };

describe('search through the engine sidecar (UA-620)', () => {
  it("shows the sidecar's status in the page's shape, the store's kinds counted as messages", async () => {
    const { caller } = fakeEngine({ 'GET /engine/search/status': () => SIDECAR_STATUS() });
    const search = new EngineSearch({ engine: () => caller, models: () => [MODEL], log: () => undefined });
    const status = await search.status();
    expect(status.chunks.byKind).toEqual({ turn: { indexed: 4, total: 5 }, note: { indexed: 1, total: 1 }, message: { indexed: 2, total: 4 } });
    expect(status.model).toMatchObject({ id: MODEL.id, ready: true, active: true, origin: 'bundled' });
    expect(status.phase).toBe('embedding');
  });

  it("reads the engine's counters for the diagnostics, and has none from an earlier engine or one that doesn't answer", async () => {
    const counters = [{ name: 'rag_search_requests_total', labels: { host: 'mac' }, value: 3 }];
    const from = (answers: Parameters<typeof fakeEngine>[0]) => searchCounters(fakeEngine(answers).caller);
    expect(await from({ 'GET /engine/search/status': () => ({ ...SIDECAR_STATUS(), counters }) })).toEqual(counters);
    expect(await from({ 'GET /engine/search/status': () => SIDECAR_STATUS() })).toBeNull();
    expect(await from({})).toBeNull();
    expect(await searchCounters({ request: () => Promise.reject(new Error('not running')) })).toBeNull();
  });

  it('keeps the pause reasons here and sends them again to a sidecar that lost them', async () => {
    let held: string[] = [];
    const { caller, requests } = fakeEngine({
      'GET /engine/search/status': () => SIDECAR_STATUS(held),
      'POST /engine/search/pause': (request) => {
        held = (JSON.parse(String(request.body)) as { reasons: string[] }).reasons;
        return SIDECAR_STATUS(held);
      },
    });
    const search = new EngineSearch({ engine: () => caller, models: () => [MODEL], log: () => undefined });
    search.pause('battery');
    search.pause('job');
    await new Promise((resolve) => setImmediate(resolve));
    expect(held).toEqual(['battery', 'job']);
    held = [];
    await search.status();
    await new Promise((resolve) => setImmediate(resolve));
    expect(held).toEqual(['battery', 'job']);
    search.resume('battery');
    await new Promise((resolve) => setImmediate(resolve));
    expect(held).toEqual(['job']);
    expect(requests.filter((r) => r.path === '/engine/search/pause').length).toBeGreaterThanOrEqual(3);
  });

  it('without a sidecar a status still answers, and a search says the engine is not running', async () => {
    const search = new EngineSearch({ engine: () => null, models: () => [MODEL], log: () => undefined });
    expect((await search.status()).chunks.total).toBe(0);
    await expect(search.query('x', { limit: 5 })).rejects.toThrow('The engine is not running.');
  });

  it('switches to any model that is on this Mac, and to no other', async () => {
    const SECOND = { ...MODEL, id: 'qwen3-embedding-0.6b', dims: 1024, origin: 'downloaded' as const };
    let model = MODEL.id;
    const { caller, requests } = fakeEngine({
      'PUT /engine/search/model': (request) => {
        model = (JSON.parse(String(request.body)) as { id: string }).id;
        return { ...SIDECAR_STATUS(), model: { id: model, dims: 1024, ready: false }, semantic: 'rebuilding' };
      },
    });
    const search = new EngineSearch({ engine: () => caller, models: () => [MODEL, SECOND], log: () => undefined });
    expect(search.activeModel).toBe(MODEL.id);
    await expect(search.setActiveModel('nope')).rejects.toThrow('No embedding model "nope" is installed.');
    expect(requests).toEqual([]);
    await expect(search.setActiveModel(SECOND.id)).resolves.toMatchObject({ model: { id: SECOND.id, active: true, ready: false }, semantic: 'rebuilding' });
    expect(search.activeModel).toBe(SECOND.id);
    await expect(search.setActiveModel(MODEL.id)).resolves.toMatchObject({ model: { id: MODEL.id, active: true } });
  });

  it('tells the sidecar when the Mac goes offline and comes back, and again when a restarted one lost it', async () => {
    let told: { reasons: string[]; offline: boolean } = { reasons: [], offline: false };
    const { caller } = fakeEngine({
      'GET /engine/search/status': () => ({ ...SIDECAR_STATUS(told.reasons), offline: told.offline, semantic: told.offline ? 'paused_offline' : 'ready' }),
      'POST /engine/search/pause': (request) => {
        told = JSON.parse(String(request.body)) as typeof told;
        return { ...SIDECAR_STATUS(told.reasons), offline: told.offline };
      },
    });
    const search = new EngineSearch({ engine: () => caller, models: () => [MODEL], log: () => undefined });
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    search.setOffline(true);
    await settled();
    expect(told).toEqual({ reasons: [], offline: true });
    expect(await search.status()).toMatchObject({ semantic: 'paused_offline', pausedBy: [] });
    told = { reasons: [], offline: false };
    await search.status();
    await settled();
    expect(told.offline).toBe(true);
    search.setOffline(false);
    await settled();
    expect(told.offline).toBe(false);
  });

  it("reads and sets an account's embedding switch on its own path", async () => {
    const { caller, requests } = fakeEngine({
      'GET /engine/partitions/cus_1/embedding': () => ({ useAccountKey: false, hasKey: true }),
      'PUT /engine/partitions/cus_1/embedding': (request) => ({ ...(JSON.parse(String(request.body)) as object), hasKey: true }),
    });
    const search = new EngineSearch({ engine: () => caller, models: () => [MODEL], log: () => undefined });
    expect(await search.embeddingSetting('cus_1')).toEqual({ useAccountKey: false, hasKey: true });
    expect(await search.setEmbeddingSetting('cus_1', true)).toEqual({ useAccountKey: true, hasKey: true });
    expect(JSON.parse(String(requests[1].body))).toEqual({ useAccountKey: true });
  });

  it('ranks notes by path from the hits, once each', async () => {
    const hit = (sourceId: string) => ({ kind: 'note', sourceId, sourceRef: '1', workspaceId: 'w', vendor: 'unbiase', createdAt: null, text: '', chunk: 0, score: 1, keywordRank: 1, vectorRank: null });
    const { caller, requests } = fakeEngine({ 'POST /engine/search/query': () => ({ mode: 'semantic', hits: [hit('a.md'), hit('b.md'), hit('a.md')] }) });
    const search = new EngineSearch({ engine: () => caller, models: () => [], log: () => undefined });
    expect(await search.rankNotes('ports', ['w', 'global'])).toEqual(['a.md', 'b.md']);
    expect(JSON.parse(String(requests[0].body))).toEqual({ q: 'ports', kinds: ['note'], workspaceIds: ['w', 'global'], limit: 200 });
  });
});

describe('the agent data folder fed to the sidecar (UA-620)', () => {
  let root: string;
  let store: AgentDataStore;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-'));
    store = new AgentDataStore(path.join(root, 'agent-data'));
  });
  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('sends only what changed, and takes out what left the folder', async () => {
    const record = store.workspace(fs.mkdtempSync(path.join(root, 'w-')), 'w');
    store.index.upsertConversation({
      conversation: { id: 'claude-code:c1', vendor: 'claude-code', vendorId: 'c1', folderId: record.id, title: 'One', startedAt: '2026-10-02T09:00:00.000Z', endedAt: null, model: null, rawPath: null },
      turns: [{ role: 'user', text: 'first turn', at: '2026-10-02T09:00:00.000Z' }, { role: 'assistant', text: 'second turn', at: null }],
      events: [],
    });
    store.writeNote(store.notesDir(record, 'memory'), '---\nname: ports\n---\n\nThe web app runs on :3500.\n', { vendor: 'claude-code', path: '/p/ports.md' }, { fileName: 'ports.md' });
    const engine = new FakeEngineSearch();
    const first = await feedAgentData(store, engine as never);
    expect(first).toMatchObject({ turns: 2, notes: 1, skipped: 0 });
    expect(engine.docs.turn.get('claude-code:c1:2')).toMatchObject({ text: 'second turn', workspaceId: record.id, vendor: 'claude-code', createdAt: '2026-10-02T09:00:00.000Z', title: 'One' });
    expect([...engine.docs.note.keys()]).toEqual([`workspaces/${record.id}/memory/ports.md`]);
    expect((await feedAgentData(store, engine as never))).toMatchObject({ turns: 0, notes: 0, skipped: 3 });
    store.index.deleteConversation('claude-code:c1');
    engine.docs.turn.set('claude-code:gone:1', { rev: 'x', text: 'gone', workspaceId: record.id, vendor: 'codex', createdAt: null, conversationId: 'claude-code:gone', seq: 1 });
    const third = await feedAgentData(store, engine as never);
    expect(third.removed).toBeGreaterThanOrEqual(1);
    expect(engine.docs.turn.has('claude-code:gone:1')).toBe(false);
  });
});

describe('the route table\'s engine.relay lines (UA-620)', () => {
  /** A plain sidecar on a Unix socket: each path answered as `answers` says, the rest 404 ENGINE_ROUTE_UNKNOWN. */
  async function sidecar(answers: Record<string, unknown>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
    const socketPath = path.join(dir, 'api.sock');
    const seen: { method: string; url: string; headers: http.IncomingHttpHeaders }[] = [];
    const server = http.createServer((req, res) => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      const answer = answers[`${req.method} ${(req.url ?? '').split('?')[0]}`];
      res.writeHead(answer ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer ?? { code: ROUTE_UNKNOWN }));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const link: EngineLink = {
      gate: () => null,
      ready: async () => true,
      open: (request, onResponse) => http.request({ socketPath, method: request.method, path: request.path, headers: request.headers }, onResponse),
    };
    const close = () => new Promise<void>((resolve) => server.close(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      resolve();
    }));
    return { link, seen, close };
  }

  it('sends the call with its query and the identity, and answers as the sidecar did', async () => {
    const engine = await sidecar({ 'GET /api/v1/instructions/search': { instructions: [{ instructionId: 'I1' }] } });
    try {
      const response = await relayHandler(engine.link)(fakeRequest({ path: '/v1/instructions/search', query: { q: 'pirate voice' } }), {});
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ instructions: [{ instructionId: 'I1' }] });
      expect(engine.seen[0]).toMatchObject({ method: 'GET', url: '/api/v1/instructions/search?q=pirate+voice' });
      expect(JSON.parse(engine.seen[0].headers['x-identity'] as string)).toEqual({ mode: 'local', partition: 'local', user: null });
    } finally {
      await engine.close();
    }
  });

  it('answers 404 ENGINE_ROUTE_UNKNOWN for a route the sidecar does not serve, and 503 while it is not ready', async () => {
    const engine = await sidecar({});
    try {
      const unknown = await relayHandler(engine.link)(fakeRequest({ path: '/v1/search', query: { q: 'x' } }), {});
      expect(unknown.status).toBe(404);
      expect((await unknown.json()).code).toBe(ROUTE_UNKNOWN);
      const starting = await relayHandler({ ...engine.link, gate: () => ({ code: 'ENGINE_STARTING', retryAfterMs: 1000 }), ready: async () => false }, 0)(fakeRequest({ path: '/v1/search', query: { q: 'x' } }), {});
      expect(starting.status).toBe(503);
      expect((await starting.json()).code).toBe('ENGINE_STARTING');
    } finally {
      await engine.close();
    }
  });
});
