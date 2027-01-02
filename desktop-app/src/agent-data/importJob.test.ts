import fs from 'fs';
import os from 'os';
import path from 'path';
import { ImportJob, WorkerHandle } from './importJob';
import type { ImportSummary, Vendor } from './model';
import { agentHomes } from '../agentHomes';
import { AgentDataStore } from './store';
import type { FromWorker, ToWorker } from './workerProtocol';

/** A worker the test drives by hand: it records what it was sent and lets the test answer. */
class FakeWorker implements WorkerHandle {
  sent: ToWorker[] = [];
  killed = false;
  private listeners: ((m: FromWorker) => void)[] = [];
  private exits: ((code: number | null) => void)[] = [];
  send(message: ToWorker): void {
    this.sent.push(message);
  }
  onMessage(listener: (m: FromWorker) => void): void {
    this.listeners.push(listener);
  }
  onExit(listener: (code: number | null) => void): void {
    this.exits.push(listener);
  }
  kill(): void {
    this.killed = true;
    this.exit(null);
  }
  emit(message: FromWorker): void {
    for (const l of this.listeners) l(message);
  }
  exit(code: number | null): void {
    for (const l of this.exits) l(code);
  }
}

const summary = (vendor: Vendor, extra: Partial<ImportSummary> = {}): ImportSummary => ({
  vendor, startedAt: 'a', finishedAt: 'b', counts: { conversations: 2, notes: 1, instructions: 0, skills: 0, mcpServers: 0 }, skipped: 0, errors: [], cancelled: false, ...extra,
});

describe('the import job', () => {
  let root: string;
  let store: AgentDataStore;
  let workers: Map<Vendor, FakeWorker>;
  let log: jest.Mock;
  let job: ImportJob;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'job-'));
    store = new AgentDataStore(path.join(root, 'agent-data'));
    workers = new Map();
    log = jest.fn();
    job = new ImportJob({
      store,
      homes: () => agentHomes({}, '/Users/someone'),
      spawn: (vendor) => {
        const worker = new FakeWorker();
        workers.set(vendor, worker);
        return worker;
      },
      log,
      cancelGraceMs: 50,
    });
  });
  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('starts one worker per vendor with the store and the homes, and follows their progress', async () => {
    const changes: string[] = [];
    job.onChange((status) => changes.push(`${status.running}:${status.progress.map((p) => `${p.vendor}=${p.phase}/${p.done}`).join(',')}`));
    const done = job.start(['claude-code', 'codex', 'codex']);
    expect([...workers.keys()]).toEqual(['claude-code', 'codex']);
    expect(workers.get('codex')!.sent).toEqual([{ type: 'start', vendor: 'codex', storeRoot: store.paths.root, homes: agentHomes({}, '/Users/someone') }]);
    expect(job.status()).toMatchObject({ running: true, vendors: ['claude-code', 'codex'] });
    workers.get('claude-code')!.emit({ type: 'progress', progress: { vendor: 'claude-code', phase: 'transcripts', done: 3, total: 10, bytes: 100 } });
    expect(job.status().progress[0]).toEqual({ vendor: 'claude-code', phase: 'transcripts', done: 3, total: 10, bytes: 100 });
    workers.get('claude-code')!.emit({ type: 'log', event: 'transcript lines skipped', fields: { bad: 1 } });
    expect(log).toHaveBeenCalledWith('transcript lines skipped', { vendor: 'claude-code', bad: 1 });
    workers.get('claude-code')!.emit({ type: 'done', summary: summary('claude-code') });
    workers.get('codex')!.emit({ type: 'done', summary: summary('codex', { counts: { conversations: 0, notes: 0, instructions: 1, skills: 0, mcpServers: 0 } }) });
    await done;
    expect(job.status()).toMatchObject({ running: false, vendors: [], progress: [] });
    expect(job.status().lastSummaries.map((s) => s.vendor)).toEqual(['claude-code', 'codex']);
    expect(store.read().imports).toHaveLength(2);
    expect(store.read().sources).toEqual({ 'claude-code': { lastImportAt: 'b' }, codex: { lastImportAt: 'b' } });
    expect(changes.some((c) => c.startsWith('true:claude-code=transcripts/3'))).toBe(true);
    expect(changes.at(-1)).toBe('false:');
  });

  it('joins a vendor already running instead of starting it twice', async () => {
    const first = job.start(['claude-code']);
    const second = job.start(['claude-code']);
    expect(workers.size).toBe(1);
    workers.get('claude-code')!.emit({ type: 'done', summary: summary('claude-code') });
    await Promise.all([first, second]);
    expect(store.read().imports).toHaveLength(1);
  });

  it('records a worker that failed, or died, as an import with one error', async () => {
    const done = job.start(['claude-code', 'codex']);
    workers.get('claude-code')!.emit({ type: 'failed', message: 'No importer for claude-code.', error: 'NO_IMPORTER' });
    workers.get('codex')!.exit(137);
    await done;
    const [claude, codex] = job.status().lastSummaries;
    expect(claude.errors).toEqual([{ path: '', code: 'No importer for claude-code.' }]);
    expect(codex.errors).toEqual([{ path: '', code: 'WORKER_EXIT_137' }]);
    expect(log).toHaveBeenCalledWith('import failed', { vendor: 'claude-code', error: 'NO_IMPORTER' });
    expect(log).toHaveBeenCalledWith('import worker exited', { vendor: 'codex', code: 137 });
  });

  it('cancel asks each worker to stop, and kills one that does not', async () => {
    const done = job.start(['claude-code', 'codex']);
    const cancelling = job.cancel();
    expect(workers.get('claude-code')!.sent.at(-1)).toEqual({ type: 'cancel' });
    workers.get('claude-code')!.emit({ type: 'done', summary: summary('claude-code', { cancelled: true }) });
    await cancelling;
    await done;
    expect(workers.get('codex')!.killed).toBe(true);
    expect(job.status().running).toBe(false);
    expect(job.status().lastSummaries.find((s) => s.vendor === 'claude-code')?.cancelled).toBe(true);
  });

  it('marks the vendors running in the store, and records an import a quit cut off as cancelled', () => {
    job.start(['claude-code']);
    expect(store.read().importing).toEqual(['claude-code']);
    const later = new ImportJob({ store, homes: () => agentHomes({}, '/x'), spawn: () => new FakeWorker(), log });
    expect(later.status().lastSummaries).toEqual([expect.objectContaining({ vendor: 'claude-code', cancelled: true })]);
    expect(store.read().importing).toEqual([]);
    expect(log).toHaveBeenCalledWith('import cut off by the last quit', { vendor: 'claude-code' });
  });

  it('starts with the summaries the store remembers', () => {
    store.recordImport(summary('opencode'));
    const later = new ImportJob({ store, homes: () => agentHomes({}, '/x'), spawn: () => new FakeWorker(), log });
    expect(later.status().lastSummaries.map((s) => s.vendor)).toEqual(['opencode']);
  });
});
