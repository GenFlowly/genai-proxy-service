import type { LogFields } from '../runner/log';
import { ImportProgress, ImportSummary, Vendor } from './model';
import type { VendorHomes } from './paths';
import type { AgentDataStore } from './store';
import type { FromWorker, ToWorker } from './workerProtocol';

/** A running worker as the job drives it. */
export interface WorkerHandle {
  send(message: ToWorker): void;
  onMessage(listener: (message: FromWorker) => void): void;
  onExit(listener: (code: number | null) => void): void;
  kill(): void;
}

export interface ImportJobOptions {
  store: AgentDataStore;
  homes: () => VendorHomes;
  /** Starts a worker process for one vendor. */
  spawn: (vendor: Vendor) => WorkerHandle;
  log: (event: string, fields?: LogFields) => void;
  now?: () => Date;
  /** How long a cancelled worker gets before it is killed. */
  cancelGraceMs?: number;
}

export interface ImportStatus {
  running: boolean;
  vendors: Vendor[];
  progress: ImportProgress[];
  /** The last summary of each vendor, from this run or the store. */
  lastSummaries: ImportSummary[];
}

interface Running {
  vendor: Vendor;
  worker: WorkerHandle;
  progress: ImportProgress;
  summary: ImportSummary | null;
  done: Promise<void>;
}

/**
 * An import of one or more vendors: one worker per vendor, all at once, each reporting progress,
 * cancellable, and recorded in the store when it ends. One import at a time: asking while one runs
 * joins it.
 */
export class ImportJob {
  private running = new Map<Vendor, Running>();
  private readonly summaries = new Map<Vendor, ImportSummary>();
  private readonly listeners: ((status: ImportStatus) => void)[] = [];
  private readonly now: () => Date;

  constructor(private readonly options: ImportJobOptions) {
    this.now = options.now ?? (() => new Date());
    const store = options.store.read();
    for (const summary of store.imports) this.summaries.set(summary.vendor, summary);
    // An import still marked as running was cut off by a quit or a crash: it is recorded as cancelled.
    for (const vendor of store.importing ?? []) {
      const at = this.now().toISOString();
      const summary: ImportSummary = { vendor, startedAt: at, finishedAt: at, counts: { conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 0 }, skipped: 0, errors: [], cancelled: true };
      this.summaries.set(vendor, summary);
      options.store.recordImport(summary);
      options.log('import cut off by the last quit', { vendor });
    }
    if (store.importing?.length) options.store.update((s) => ({ ...s, importing: [] }));
  }

  private markRunning(): void {
    const vendors = [...this.running.keys()];
    this.options.store.update((s) => ({ ...s, importing: vendors }));
  }

  get active(): boolean {
    return this.running.size > 0;
  }

  onChange(listener: (status: ImportStatus) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  status(): ImportStatus {
    return {
      running: this.active,
      vendors: [...this.running.keys()],
      progress: [...this.running.values()].map((r) => r.progress),
      lastSummaries: [...this.summaries.values()].sort((a, b) => a.vendor.localeCompare(b.vendor)),
    };
  }

  /** Starts the vendors not already running; resolves when every started one has ended. */
  start(vendors: Vendor[]): Promise<void> {
    const homes = this.options.homes();
    const started: Promise<void>[] = [];
    for (const vendor of new Set(vendors)) {
      const already = this.running.get(vendor);
      if (already) {
        started.push(already.done);
        continue;
      }
      started.push(this.startOne(vendor, homes));
    }
    this.changed();
    return Promise.all(started).then(() => undefined);
  }

  private startOne(vendor: Vendor, homes: VendorHomes): Promise<void> {
    const worker = this.options.spawn(vendor);
    const startedAt = this.now().toISOString();
    const entry: Running = { vendor, worker, progress: { vendor, phase: 'starting', done: 0, total: 0, bytes: 0 }, summary: null, done: Promise.resolve() };
    entry.done = new Promise<void>((resolve) => {
      let ended = false;
      const end = (summary: ImportSummary) => {
        if (ended) return;
        ended = true;
        this.summaries.set(vendor, summary);
        this.running.delete(vendor);
        this.options.store.recordImport(summary);
        this.markRunning();
        this.options.log('import ended', { vendor, conversations: summary.counts.conversations, notes: summary.counts.notes, errors: summary.errors.length, cancelled: summary.cancelled });
        this.changed();
        resolve();
      };
      worker.onMessage((message) => {
        if (message.type === 'progress') {
          entry.progress = message.progress;
          this.changed();
        } else if (message.type === 'log') {
          this.options.log(message.event, { vendor, ...message.fields });
        } else if (message.type === 'done') {
          entry.summary = message.summary;
          end(message.summary);
        } else if (message.type === 'failed') {
          this.options.log('import failed', { vendor, message: message.message });
          end({ vendor, startedAt, finishedAt: this.now().toISOString(), counts: { conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 0 }, skipped: 0, errors: [{ path: '', code: message.message.slice(0, 80) }], cancelled: false });
        }
      });
      worker.onExit((code) => {
        if (ended) return;
        this.options.log('import worker exited', { vendor, code });
        end(entry.summary ?? { vendor, startedAt, finishedAt: this.now().toISOString(), counts: { conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 0 }, skipped: 0, errors: [{ path: '', code: `WORKER_EXIT_${code ?? 'signal'}` }], cancelled: false });
      });
    });
    this.running.set(vendor, entry);
    this.markRunning();
    this.options.log('import started', { vendor });
    worker.send({ type: 'start', vendor, storeRoot: this.options.store.paths.root, homes });
    return entry.done;
  }

  /** Asks every running worker to stop at its next file; one that doesn't is killed after a grace period. */
  async cancel(): Promise<void> {
    const entries = [...this.running.values()];
    for (const entry of entries) entry.worker.send({ type: 'cancel' });
    const grace = this.options.cancelGraceMs ?? 10_000;
    const timer = new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), grace).unref?.());
    const result = await Promise.race([Promise.all(entries.map((e) => e.done)).then(() => 'done' as const), timer]);
    if (result === 'late') for (const entry of entries) if (this.running.has(entry.vendor)) entry.worker.kill();
    await Promise.all(entries.map((e) => e.done));
  }

  private changed(): void {
    const status = this.status();
    for (const listener of this.listeners) listener(status);
  }
}
