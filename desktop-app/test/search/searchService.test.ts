import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ConversationRecord } from '../../src/agent-data/model';
import { AgentDataStore } from '../../src/agent-data/store';
import { ChunkIndex } from '../../src/search/chunks';
import { fakeModel } from '../../src/search/embedding/fakeModel';
import type { ModelManifest } from '../../src/search/embedding/types';
import { EmbedWorkerHandle, FromEmbedWorker, ToEmbedWorker } from '../../src/search/embedWorkerProtocol';
import { BUILD_WORKSPACE, SearchService, SearchServiceDeps, SearchStatus } from '../../src/search/searchService';
import { BuildStore } from '../../src/store/buildStore';

function record(id: string, folderId: string, texts: string[]): ConversationRecord {
  return {
    conversation: { id: `claude-code:${id}`, vendor: 'claude-code', vendorId: id, folderId, title: texts[0], startedAt: '2026-12-01T10:00:00.000Z', endedAt: null, model: null, rawPath: null },
    turns: texts.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text, at: `2026-12-01T10:${String(i).padStart(2, '0')}:00.000Z` })),
    events: [],
  };
}

/** A worker handle that never loads: the model it is asked for fails. */
function failingSpawn(): EmbedWorkerHandle {
  const listeners: ((m: FromEmbedWorker) => void)[] = [];
  return {
    send: (message: ToEmbedWorker) => {
      if (message.type === 'load') setImmediate(() => listeners.forEach((l) => l({ type: 'error', id: null, message: 'no runtime here' })));
    },
    onMessage: (listener) => listeners.push(listener),
    onExit: () => undefined,
    kill: () => undefined,
  };
}

/** Turns of the event loop until the condition holds, or a thousand have gone by. */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i++) await new Promise((resolve) => setImmediate(resolve));
  expect(condition()).toBe(true);
}

describe('the search service', () => {
  let root: string;
  let agentData: AgentDataStore;
  let buildStore: BuildStore;
  let index: ChunkIndex;
  let log: jest.Mock;
  let services: SearchService[];
  const modelA = fakeModel(16, 'fake-a');
  const modelB = fakeModel(8, 'fake-b');
  let clock: number;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'search-service-'));
    agentData = new AgentDataStore(path.join(root, 'agent-data'));
    clock = Date.UTC(2026, 11, 22, 12, 0, 0);
    buildStore = new BuildStore(agentData.paths.indexFile, { now: () => new Date((clock += 1000)) });
    index = new ChunkIndex(agentData.paths.indexFile);
    log = jest.fn();
    services = [];
  });

  afterEach(async () => {
    for (const service of services) await service.stop();
    index.close();
    buildStore.close();
    agentData.close();
    jest.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function make(overrides: Partial<SearchServiceDeps> = {}): SearchService {
    const service = new SearchService({
      index,
      agentData,
      buildStore,
      models: { builtin: [modelA, modelB] },
      spawn: () => {
        throw new Error('a built-in model needs no worker');
      },
      log,
      now: () => new Date('2026-12-22T12:00:00.000Z'),
      batchSize: 2,
      debounceMs: 100,
      startDelayMs: 1000,
      ...overrides,
    });
    services.push(service);
    return service;
  }

  function seed() {
    const workspace = agentData.workspace(path.join(root, 'project'), 'project');
    agentData.index.upsertConversation(record('c1', workspace.id, ['Fix the sqlite index', 'Done: the index is fixed']));
    agentData.index.upsertConversation(record('c2', workspace.id, ['Bake sourdough bread']));
    agentData.writeNote(agentData.notesDir(workspace, 'memory'), '# Ports\n\nThe web app runs on 3500.', { vendor: 'claude-code', path: '/p/ports.md' }, { fileName: 'ports.md' });
    const conversation = buildStore.createConversation('local', { title: 'Build chat' });
    buildStore.appendMessage('local', { conversationId: conversation.id, role: 'user', content: 'rename the sqlite table' });
    buildStore.appendMessage('local', { conversationId: conversation.id, role: 'assistant', content: 'renamed it', aiVendor: 'claude-code' });
    return { workspace, conversation };
  }

  it('runs a first pass after start: turns, notes and Build messages are chunked, then embedded, with the status moving idle → indexing → embedding → idle', async () => {
    seed();
    const service = make();
    const phases: string[] = [];
    service.onStatus((status) => phases.push(status.phase));
    expect(service.status()).toMatchObject({ phase: 'idle', chunks: { indexed: 0, total: 0 }, model: { id: 'fake-a', ready: false, active: true, origin: 'builtin', sizeBytes: 0 }, lastIndexedAt: null });
    expect(service.status().models.map((m) => [m.id, m.active])).toEqual([['fake-a', true], ['fake-b', false]]);
    service.start();
    await jest.advanceTimersByTimeAsync(999);
    expect(service.status().phase).toBe('idle');
    await jest.advanceTimersByTimeAsync(1);
    await until(() => service.status().phase !== 'idle');
    await service.idle();
    const status = service.status();
    expect(status).toMatchObject({ phase: 'idle', progress: null, lastError: null, lastIndexedAt: '2026-12-22T12:00:00.000Z' });
    expect(status.chunks).toEqual({ indexed: 6, total: 6, byKind: { turn: { indexed: 3, total: 3 }, message: { indexed: 2, total: 2 }, note: { indexed: 1, total: 1 } } });
    expect(status.model).toMatchObject({ id: 'fake-a', ready: true });
    expect(phases.filter((p, i) => phases[i - 1] !== p)).toEqual(['indexing', 'embedding', 'idle']);
    expect(index.keywordSearch('sqlite').map((h) => [h.kind, h.workspaceId, h.accountId]).sort()).toEqual([['message', BUILD_WORKSPACE, 'local'], ['turn', agentData.workspaces()[0].id, null]]);
    expect(log.mock.calls.map(([event]) => event)).toEqual(expect.arrayContaining(['search sources indexed', 'search build messages indexed', 'search model loaded', 'search vectors made']));
    const again = await service.search('sqlite', {}, 10);
    expect(again.mode).toBe('semantic');
    expect(again.hits.slice(0, 2).map((h) => h.chunk.kind).sort()).toEqual(['message', 'turn']);
    expect(again.hits.slice(0, 2).every((h) => h.keywordRank !== null && h.vectorRank !== null)).toBe(true);
  });

  it('chunks a Build message as it is written, and makes its vector once the writes settle', async () => {
    const { conversation } = seed();
    const service = make();
    service.start();
    await jest.advanceTimersByTimeAsync(1000);
    await until(() => service.status().phase !== 'idle');
    await service.idle();
    expect(service.status().chunks.indexed).toBe(6);
    buildStore.appendMessage('local', { conversationId: conversation.id, role: 'user', content: 'a brand new quokka question' });
    expect(index.keywordSearch('quokka')).toHaveLength(1);
    expect(service.status().chunks).toMatchObject({ indexed: 6, total: 7 });
    expect((await service.search('quokka')).mode).toBe('keyword');
    buildStore.appendMessage('local', { conversationId: conversation.id, role: 'assistant', content: 'quokkas are marsupials', aiVendor: 'codex' });
    await jest.advanceTimersByTimeAsync(99);
    expect(service.status().chunks.indexed).toBe(6);
    await jest.advanceTimersByTimeAsync(1);
    await until(() => service.status().phase !== 'idle');
    await service.idle();
    expect(service.status().chunks).toMatchObject({ indexed: 8, total: 8 });
    expect((await service.search('quokka')).mode).toBe('semantic');
    expect(index.chunk(index.keywordSearch('marsupials')[0].chunkId)?.vendor).toBe('codex');
  });

  it('pauses for a job or the person, stops at the next batch, and continues when every reason is gone; a user pause survives a restart', async () => {
    seed();
    for (let i = 0; i < 20; i++) agentData.index.upsertConversation(record(`big${i}`, 'other', [`turn number ${i}`]));
    const service = make();
    service.start();
    await jest.advanceTimersByTimeAsync(1000);
    await until(() => service.status().phase === 'embedding' && service.status().chunks.indexed > 0);
    service.pause('job');
    await service.idle();
    const paused = service.status();
    expect(paused.phase).toBe('paused');
    expect(paused.pausedBy).toEqual(['job']);
    expect(paused.chunks.indexed).toBeGreaterThan(0);
    expect(paused.chunks.indexed).toBeLessThan(paused.chunks.total);
    service.pause('user');
    service.resume('job');
    await jest.advanceTimersByTimeAsync(50);
    await service.idle();
    expect(service.status()).toMatchObject({ phase: 'paused', pausedBy: ['user'] });
    expect(service.isPaused).toBe(true);
    const restarted = make();
    expect(restarted.status()).toMatchObject({ phase: 'paused', pausedBy: ['user'] });
    await restarted.stop();
    service.resume('user');
    await jest.advanceTimersByTimeAsync(0);
    await until(() => service.status().phase !== 'paused');
    await service.idle();
    const done = service.status();
    expect(done.phase).toBe('idle');
    expect(done.chunks.indexed).toBe(done.chunks.total);
    expect(index.setting('indexer.userPaused')).toBeNull();
  });

  it('is cancellable and resumable: a pass cut off leaves its checkpoint, and another service over the same index finishes it', async () => {
    const { conversation } = seed();
    for (let i = 0; i < 30; i++) buildStore.appendMessage('local', { conversationId: conversation.id, role: 'user', content: `message number ${i} about topic${i % 5}` });
    const service = make();
    const pass = service.indexNow();
    await until(() => service.status().phase === 'embedding');
    service.cancel();
    await pass;
    const cut = service.status();
    expect(cut.phase).toBe('idle');
    expect(cut.chunks.total).toBe(36);
    expect(cut.chunks.indexed).toBeLessThan(36);
    expect(cut.lastIndexedAt).toBeNull();
    expect(index.setting('indexer.state')).toBe('running');
    expect(JSON.parse(index.setting('indexer.messagesCursor')!)).toMatchObject({ id: expect.any(String), createdAt: expect.any(String) });
    await service.stop();
    const next = make();
    await next.indexNow();
    expect(next.status()).toMatchObject({ phase: 'idle', chunks: { indexed: 36, total: 36 }, lastIndexedAt: '2026-12-22T12:00:00.000Z' });
    expect(index.setting('indexer.state')).toBe('done');
    buildStore.deleteConversation('local', conversation.id);
    await next.indexNow();
    expect(next.status().chunks.byKind.message).toEqual({ indexed: 0, total: 0 });
  });

  it('reports progress with a rate while embedding', async () => {
    seed();
    const service = make();
    const seen: SearchStatus['progress'][] = [];
    service.onStatus((status) => {
      if (status.progress) seen.push(status.progress);
    });
    await service.indexNow();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toMatchObject({ done: 0, total: 6 });
    expect(service.status().progress).toBeNull();
  });

  it('searches by words alone until the model is up, then fuses, and ranks notes for the context pack', async () => {
    const { workspace } = seed();
    agentData.writeNote(agentData.notesDir(workspace, 'learned'), 'Tests need DynamoDB Local before they run.', { vendor: 'claude-code', path: '/p/l.md' }, { fileName: 'dynamo.md' });
    agentData.writeNote(agentData.notesDir(agentData.global, 'memory'), 'Prefer unittest over pytest.', { vendor: 'unbiase', path: '/p/g.md' }, { fileName: 'style.md' });
    const service = make();
    expect(await service.search('   ')).toEqual({ hits: [], mode: 'keyword' });
    await service.indexNow();
    const ranked = await service.rankNotes('which port does the web app use', [workspace.id, 'global']);
    expect(ranked[0]).toBe(`workspaces/${workspace.id}/memory/ports.md`);
    expect(ranked).toContain('global/memory/style.md');
    expect(await service.rankNotes('which port does the web app use', ['nowhere'])).toEqual([]);
    const byAccount = await service.search('sqlite', { accountId: 'local', kind: 'message' });
    expect(byAccount.hits.every((h) => h.chunk.kind === 'message' && h.chunk.accountId === 'local')).toBe(true);
    expect(byAccount.hits[0].chunk.text).toContain('sqlite');
    expect(byAccount.mode).toBe('semantic');
  });

  it('switches the active model: the new table fills on the next pass, search uses it at once, and the old table goes when the new one is complete', async () => {
    seed();
    const service = make();
    await service.indexNow();
    expect(index.db.prepare("select name from sqlite_master where name = 'vectors_fake_a'").get()).toBeDefined();
    const switched = service.setActiveModel('fake-b');
    expect(switched.model).toMatchObject({ id: 'fake-b', ready: false, dims: 8 });
    expect(switched.chunks.indexed).toBe(0);
    expect((await service.search('sqlite')).mode).toBe('keyword');
    await jest.advanceTimersByTimeAsync(0);
    await until(() => service.status().phase !== 'idle');
    await service.idle();
    expect(service.status()).toMatchObject({ model: { id: 'fake-b', ready: true }, chunks: { indexed: 6, total: 6 } });
    expect(index.db.prepare("select name from sqlite_master where name = 'vectors_fake_a'").get()).toBeUndefined();
    expect(index.db.prepare("select name from sqlite_master where name = 'vectors_fake_b'").get()).toBeDefined();
    expect(() => service.setActiveModel('nope')).toThrow(/No embedding model/);
    expect(log).toHaveBeenCalledWith('search model switched', { from: 'fake-a', to: 'fake-b' });
    expect(log).toHaveBeenCalledWith('search model table dropped', { model: 'fake-a' });
  });

  it('says when the model will not load and answers by words meanwhile', async () => {
    seed();
    const downloadedDir = path.join(root, 'models');
    const dir = path.join(downloadedDir, 'broken');
    fs.mkdirSync(path.join(dir, 'onnx'), { recursive: true });
    const manifest: ModelManifest = { id: 'broken-model', dims: 4, maxTokens: 128, variants: { int8: 'onnx/model_quantized.onnx' }, files: [{ path: 'onnx/model_quantized.onnx', size: 3, sha256: 'x' }, { path: 'tokenizer.json', size: 2, sha256: 'y' }] };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(dir, 'onnx', 'model_quantized.onnx'), 'abc');
    fs.writeFileSync(path.join(dir, 'tokenizer.json'), '{}');
    const service = make({ models: { downloadedDir }, spawn: failingSpawn, loadTimeoutMs: 1000 });
    expect(service.status().model).toMatchObject({ id: 'broken-model', sizeBytes: 5, origin: 'downloaded' });
    await service.indexNow();
    const status = service.status();
    expect(status).toMatchObject({ phase: 'idle', lastError: 'SEARCH_MODEL_LOAD_FAILED', chunks: { indexed: 0, total: 6 }, model: { ready: false } });
    const result = await service.search('sqlite');
    expect(result.mode).toBe('keyword');
    expect(result.hits.length).toBe(2);
    expect(result.hits.every((h) => h.vectorRank === null)).toBe(true);
    expect(log).toHaveBeenCalledWith('search model load failed', { model: 'broken-model', message: 'no runtime here' });
  });

  it('does nothing without a model installed, and stop ends the hooks', async () => {
    const { conversation } = seed();
    const service = make({ models: {} });
    expect(service.status().model).toBeNull();
    await service.indexNow();
    expect(service.status()).toMatchObject({ phase: 'idle', chunks: { indexed: 0, total: 6 }, lastError: null });
    service.start();
    await service.stop();
    buildStore.appendMessage('local', { conversationId: conversation.id, role: 'user', content: 'after the stop' });
    expect(index.keywordSearch('stop')).toEqual([]);
  });
});
