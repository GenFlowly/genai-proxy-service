import fs from 'fs';
import type { LogFields } from '../runner/log';
import type { Vendor } from './model';

export interface WatchedFolder {
  vendor: Vendor;
  dir: string;
}

export interface WatcherDeps {
  /** The folders to watch: the vendor copies, from TerminalSwitch.homes(). */
  folders: () => WatchedFolder[];
  /** Runs an import of one vendor; the caller gives ImportJob.start([vendor]). */
  importVendor: (vendor: Vendor) => Promise<void>;
  log: (event: string, fields?: LogFields) => void;
  /** How long after the last change an import starts. */
  debounceMs?: number;
  /** How often a folder that is not there yet is looked for again. */
  retryMs?: number;
  watch?: typeof fs.watch;
  now?: () => Date;
}

/** Changes that never mean new data: locks, half-written files, editors' leftovers, SQLite's shared memory. */
const IGNORED = /(\.lock|\.tmp|\.swp|~|-shm|-journal)$/i;

/**
 * The files an import reads, relative to a vendor's folder. Anything else that changes in the
 * folder (caches, logs, sign-ins, the vendor's bookkeeping) starts nothing.
 */
const IMPORTABLE: RegExp[] = [
  /^projects\/.+\.(jsonl|md)$/i,
  /^sessions\/.+\.jsonl$/i,
  /^memory\/.+\.md$/i,
  /^memories\/.+/i,
  /^(CLAUDE|AGENTS)\.md$/,
  /^skills\/(?!\.system\/).+/,
  /^(state|memories)_\d+\.sqlite(-wal)?$/,
  /^history\.jsonl$/,
];

export function isImportableChange(relative: string): boolean {
  const name = relative.split('\\').join('/');
  if (IGNORED.test(name)) return false;
  return IMPORTABLE.some((pattern) => pattern.test(name));
}

interface Watched {
  folder: WatchedFolder;
  watcher: fs.FSWatcher | null;
  debounce: NodeJS.Timeout | null;
  retry: NodeJS.Timeout | null;
  missingLogged: boolean;
  running: boolean;
  queued: boolean;
}

/**
 * Live indexing while the Terminal switch is on (UA-403): watches the vendor copies and imports a
 * vendor a little after its files stop changing. One import at a time per vendor; changes during
 * one queue a single run after it.
 */
export class AgentDataWatcher {
  private readonly watched = new Map<Vendor, Watched>();
  private readonly listeners: ((version: number) => void)[] = [];
  private readonly debounceMs: number;
  private readonly retryMs: number;
  private readonly watch: typeof fs.watch;
  private started = false;
  private versionCount = 0;

  constructor(private readonly deps: WatcherDeps) {
    this.debounceMs = deps.debounceMs ?? 2000;
    this.retryMs = deps.retryMs ?? 30_000;
    this.watch = deps.watch ?? fs.watch;
  }

  /** Goes up every time an import the watcher started has ended. */
  get version(): number {
    return this.versionCount;
  }

  onChange(listener: (version: number) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const folder of this.deps.folders()) {
      const entry: Watched = { folder, watcher: null, debounce: null, retry: null, missingLogged: false, running: false, queued: false };
      this.watched.set(folder.vendor, entry);
      this.attach(entry);
    }
  }

  stop(): void {
    this.started = false;
    for (const entry of this.watched.values()) {
      entry.watcher?.close();
      entry.watcher = null;
      if (entry.debounce) clearTimeout(entry.debounce);
      if (entry.retry) clearTimeout(entry.retry);
      entry.debounce = null;
      entry.retry = null;
      entry.queued = false;
    }
    this.watched.clear();
  }

  private attach(entry: Watched): void {
    const { vendor, dir } = entry.folder;
    if (!fs.existsSync(dir)) {
      if (!entry.missingLogged) {
        this.deps.log('watch folder missing, will look again', { vendor, path: dir });
        entry.missingLogged = true;
      }
      entry.retry = setTimeout(() => {
        entry.retry = null;
        if (this.started) this.attach(entry);
      }, this.retryMs);
      entry.retry.unref?.();
      return;
    }
    try {
      const watcher = this.watch(dir, { recursive: true }, (_event, filename) => this.changed(entry, filename));
      watcher.on('error', (error: Error) => {
        this.deps.log('watch failed, will look again', { vendor, path: dir, message: error.message });
        watcher.close();
        if (entry.watcher === watcher) entry.watcher = null;
        if (this.started && !entry.retry) {
          entry.retry = setTimeout(() => {
            entry.retry = null;
            if (this.started) this.attach(entry);
          }, this.retryMs);
          entry.retry.unref?.();
        }
      });
      entry.watcher = watcher;
      entry.missingLogged = false;
      this.deps.log('watching', { vendor, path: dir });
    } catch (error) {
      this.deps.log('watch failed', { vendor, path: dir, message: error instanceof Error ? error.message : String(error) });
    }
  }

  private changed(entry: Watched, filename: string | Buffer | null): void {
    // Without a name the change can't be placed, so it counts: better one import too many than a missed one.
    if (filename !== null && !isImportableChange(filename.toString())) return;
    if (entry.debounce) clearTimeout(entry.debounce);
    entry.debounce = setTimeout(() => {
      entry.debounce = null;
      this.run(entry);
    }, this.debounceMs);
  }

  private run(entry: Watched): void {
    if (!this.started) return;
    if (entry.running) {
      entry.queued = true;
      return;
    }
    const { vendor } = entry.folder;
    entry.running = true;
    this.deps.log('live import started', { vendor });
    this.deps.importVendor(vendor)
      .catch((error: unknown) => this.deps.log('live import failed', { vendor, message: error instanceof Error ? error.message : String(error) }))
      .then(() => {
        entry.running = false;
        this.versionCount++;
        for (const listener of this.listeners) listener(this.versionCount);
        if (entry.queued) {
          entry.queued = false;
          this.run(entry);
        }
      });
  }
}
