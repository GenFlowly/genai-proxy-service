import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Vendor } from './model';
import { AgentDataWatcher, isImportableChange } from './watcher';

interface Handle {
  dir: string;
  listener: fs.WatchListener<string>;
  closed: boolean;
  error?: (error: Error) => void;
}

/** A stand-in for fs.watch: it records what is watched and lets the test fire changes. */
class FakeWatch {
  readonly handles: Handle[] = [];
  readonly fn = ((dir: string, _options: unknown, listener: fs.WatchListener<string>) => {
    const handle: Handle = { dir, listener, closed: false };
    this.handles.push(handle);
    const watcher = {
      close: () => {
        handle.closed = true;
      },
      on: (event: string, callback: (error: Error) => void) => {
        if (event === 'error') handle.error = callback;
        return watcher;
      },
    };
    return watcher;
  }) as unknown as typeof fs.watch;

  fire(dir: string, name: string): void {
    for (const handle of this.handles) if (handle.dir === dir && !handle.closed) handle.listener('rename', name);
  }

  get open(): Handle[] {
    return this.handles.filter((h) => !h.closed);
  }
}

/** An import the test ends by hand. */
class Imports {
  readonly started: Vendor[] = [];
  private readonly pending: (() => void)[] = [];
  private readonly failing: (() => void)[] = [];
  readonly run = (vendor: Vendor): Promise<void> => {
    this.started.push(vendor);
    return new Promise<void>((resolve, reject) => {
      this.pending.push(resolve);
      this.failing.push(() => reject(new Error('index locked')));
    });
  };
  finish(): void {
    this.pending.shift()?.();
    this.failing.shift();
  }
  fail(): void {
    this.failing.shift()?.();
    this.pending.shift();
  }
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('what a change in a vendor copy means', () => {
  it.each([
    'projects/-Users-me-code/11111111-1111-4111-8111-111111111111.jsonl',
    'projects/-Users-me-code/2222/subagents/agent-1.jsonl',
    'projects/-Users-me-code/memory/MEMORY.md',
    'sessions/2026/12/20/rollout-2026-12-20T10-00-00-abc.jsonl',
    'memory/notes.md',
    'memories/MEMORY.md',
    'CLAUDE.md',
    'AGENTS.md',
    'skills/probe/SKILL.md',
    'skills/probe/scripts/run.sh',
    'state_5.sqlite',
    'state_5.sqlite-wal',
    'memories_1.sqlite',
    'history.jsonl',
  ])('%s is importable', (name) => {
    expect(isImportableChange(name)).toBe(true);
  });

  it.each([
    'auth.json',
    'auth.json.lock',
    '.credentials.json',
    'state_5.sqlite-shm',
    'sessions/2026/12/20/rollout.jsonl.tmp',
    'projects/-Users-me-code/x.jsonl.lock',
    'skills/.system/skill-creator/SKILL.md',
    'paste-cache/abc.txt',
    'shell-snapshots/snap.sh',
    'logs_2.sqlite',
    'settings.json',
    'config.toml',
    'debug/latest.log',
  ])('%s starts nothing', (name) => {
    expect(isImportableChange(name)).toBe(false);
  });
});

describe('the agent data watcher', () => {
  let root: string;
  let claude: string;
  let codex: string;
  let watch: FakeWatch;
  let imports: Imports;
  let log: jest.Mock;
  let watcher: AgentDataWatcher;

  const make = (folders = [{ vendor: 'claude-code' as Vendor, dir: claude }, { vendor: 'codex' as Vendor, dir: codex }]) =>
    new AgentDataWatcher({ folders: () => folders, importVendor: imports.run, log, watch: watch.fn, retryMs: 30_000 });

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'watcher-'));
    claude = path.join(root, 'vendors', 'claude-code');
    codex = path.join(root, 'vendors', 'codex');
    fs.mkdirSync(claude, { recursive: true });
    fs.mkdirSync(codex, { recursive: true });
    watch = new FakeWatch();
    imports = new Imports();
    log = jest.fn();
    watcher = make();
  });
  afterEach(() => {
    watcher.stop();
    jest.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('watches each folder recursively and imports a vendor 2 s after its last change, many changes making one run', () => {
    watcher.start();
    expect(watch.open.map((h) => h.dir)).toEqual([claude, codex]);
    watch.fire(claude, 'projects/-Users-me-code/a.jsonl');
    jest.advanceTimersByTime(1500);
    watch.fire(claude, 'projects/-Users-me-code/a.jsonl');
    watch.fire(claude, 'projects/-Users-me-code/memory/MEMORY.md');
    jest.advanceTimersByTime(1500);
    expect(imports.started).toEqual([]);
    jest.advanceTimersByTime(500);
    expect(imports.started).toEqual(['claude-code']);
    expect(log).toHaveBeenCalledWith('live import started', { vendor: 'claude-code' });
  });

  it('keeps the vendors apart: a change in each starts an import of each', () => {
    watcher.start();
    watch.fire(claude, 'CLAUDE.md');
    watch.fire(codex, 'sessions/2026/12/21/rollout-x.jsonl');
    jest.advanceTimersByTime(2000);
    expect(imports.started.sort()).toEqual(['claude-code', 'codex']);
  });

  it('a lock, a temporary file or a cache changing starts nothing', () => {
    watcher.start();
    watch.fire(codex, 'auth.json.lock');
    watch.fire(codex, 'sessions/2026/12/21/rollout-x.jsonl.tmp');
    watch.fire(codex, 'state_5.sqlite-shm');
    watch.fire(claude, 'paste-cache/abc.txt');
    jest.advanceTimersByTime(10_000);
    expect(imports.started).toEqual([]);
  });

  it('a change without a file name counts as one', () => {
    watcher.start();
    watch.handles[0].listener('rename', null);
    jest.advanceTimersByTime(2000);
    expect(imports.started).toEqual(['claude-code']);
  });

  it('runs one import at a time per vendor: changes during one queue a single run after it', async () => {
    watcher.start();
    watch.fire(claude, 'CLAUDE.md');
    jest.advanceTimersByTime(2000);
    expect(imports.started).toEqual(['claude-code']);

    watch.fire(claude, 'projects/p/a.jsonl');
    jest.advanceTimersByTime(2000);
    watch.fire(claude, 'projects/p/b.jsonl');
    jest.advanceTimersByTime(2000);
    watch.fire(claude, 'projects/p/c.jsonl');
    jest.advanceTimersByTime(2000);
    expect(imports.started).toEqual(['claude-code']);

    imports.finish();
    await settle();
    expect(imports.started).toEqual(['claude-code', 'claude-code']);
    expect(watcher.version).toBe(1);

    imports.finish();
    await settle();
    expect(imports.started).toEqual(['claude-code', 'claude-code']);
    expect(watcher.version).toBe(2);
  });

  it('the version goes up when an import ends, failed or not, and listeners hear it', async () => {
    const heard: number[] = [];
    const stop = watcher.onChange((version) => heard.push(version));
    watcher.start();
    expect(watcher.version).toBe(0);

    watch.fire(codex, 'AGENTS.md');
    jest.advanceTimersByTime(2000);
    imports.finish();
    await settle();
    expect(watcher.version).toBe(1);
    expect(heard).toEqual([1]);

    watch.fire(codex, 'AGENTS.md');
    jest.advanceTimersByTime(2000);
    imports.fail();
    await settle();
    expect(watcher.version).toBe(2);
    expect(heard).toEqual([1, 2]);
    expect(log).toHaveBeenCalledWith('live import failed', { vendor: 'codex', error: expect.stringMatching(/^Error at (?!.*locked)/) });

    stop();
    watch.fire(codex, 'AGENTS.md');
    jest.advanceTimersByTime(2000);
    imports.finish();
    await settle();
    expect(watcher.version).toBe(3);
    expect(heard).toEqual([1, 2]);
  });

  it('stop closes the watchers and drops a pending change; starting again watches afresh', () => {
    watcher.start();
    watch.fire(claude, 'CLAUDE.md');
    jest.advanceTimersByTime(1000);
    watcher.stop();
    expect(watch.open).toEqual([]);
    jest.advanceTimersByTime(5000);
    expect(imports.started).toEqual([]);

    watcher.start();
    expect(watch.open.map((h) => h.dir)).toEqual([claude, codex]);
    watch.fire(codex, 'AGENTS.md');
    jest.advanceTimersByTime(2000);
    expect(imports.started).toEqual(['codex']);
  });

  it('a folder that is not there yet is logged once and looked for every 30 s', () => {
    fs.rmSync(codex, { recursive: true });
    watcher.start();
    expect(watch.open.map((h) => h.dir)).toEqual([claude]);
    expect(log).toHaveBeenCalledWith('watch folder missing, will look again', { vendor: 'codex', path: codex });

    jest.advanceTimersByTime(30_000);
    expect(watch.open.map((h) => h.dir)).toEqual([claude]);
    expect(log.mock.calls.filter(([event]) => event === 'watch folder missing, will look again')).toHaveLength(1);

    fs.mkdirSync(codex, { recursive: true });
    jest.advanceTimersByTime(30_000);
    expect(watch.open.map((h) => h.dir)).toEqual([claude, codex]);
    watch.fire(codex, 'memories/MEMORY.md');
    jest.advanceTimersByTime(2000);
    expect(imports.started).toEqual(['codex']);
  });

  it('a watcher that errors is closed and the folder is looked for again', () => {
    watcher.start();
    watch.handles[0].error?.(new Error('EMFILE'));
    expect(watch.open.map((h) => h.dir)).toEqual([codex]);
    expect(log).toHaveBeenCalledWith('watch failed, will look again', { vendor: 'claude-code', path: claude, error: expect.stringMatching(/^Error at /) });
    jest.advanceTimersByTime(30_000);
    expect(watch.open.map((h) => h.dir)).toEqual([codex, claude]);
  });
});
