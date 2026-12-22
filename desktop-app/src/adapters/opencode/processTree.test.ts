import childProcess, { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { alive } from '../../../test/processes';
import { listProcesses, ProcessInfo, ProcessTracker, sharedList, trackEvery } from './processTree';

const p = (pid: number, ppid: number, pgid: number, started = 'Mon Dec 15 10:00:00 2026'): ProcessInfo => ({ pid, ppid, pgid, started });

describe('ProcessTracker', () => {
  let kill: jest.SpyInstance;
  beforeEach(() => {
    kill = jest.spyOn(process, 'kill').mockImplementation(() => true);
  });
  afterEach(() => kill.mockRestore());

  it("finds what runs under the CLI, in any process group, and remembers it once its parent's gone", async () => {
    let list = [p(100, 1, 100), p(200, 100, 200), p(300, 200, 300), p(301, 300, 300), p(999, 1, 999)];
    const tracker = new ProcessTracker(100, async () => list);
    await tracker.scan();
    expect(tracker.found.map((i) => i.pid).sort()).toEqual([200, 300, 301]);
    // The CLI and its server ended; the command's shell lives on, reparented.
    list = [p(300, 1, 300), p(301, 300, 300), p(302, 301, 300), p(999, 1, 999)];
    await tracker.scan();
    expect(tracker.found.map((i) => i.pid).sort()).toEqual([200, 300, 301, 302]);
    expect(await tracker.signal('SIGKILL')).toBe(3);
    expect(kill.mock.calls.map(([pid]) => pid).sort()).toEqual([300, 301, 302]);
  });

  it("ends what's left in a group it saw, even after the group's leader ended", async () => {
    let list = [p(100, 1, 100), p(300, 100, 300)];
    const tracker = new ProcessTracker(100, async () => list);
    await tracker.scan();
    list = [p(305, 1, 300)];
    expect(await tracker.signal('SIGTERM')).toBe(1);
    expect(kill).toHaveBeenCalledWith(305, 'SIGTERM');
  });

  it('leaves alone a process that got a remembered id later, and its group', async () => {
    let list = [p(100, 1, 100), p(300, 100, 300)];
    const tracker = new ProcessTracker(100, async () => list);
    await tracker.scan();
    list = [p(300, 1, 300, 'Mon Dec 15 11:00:00 2026'), p(301, 300, 300)];
    expect(await tracker.signal('SIGKILL')).toBe(0);
    expect(kill).not.toHaveBeenCalled();
  });

  it('never signals itself or launchd, and carries on past a process that has ended', async () => {
    const tracker = new ProcessTracker(1, async () => [p(1, 0, 1), p(process.pid, 1, process.pid), p(50, 1, 50)]);
    await tracker.scan();
    kill.mockImplementation((pid: number) => {
      if (pid === 50) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
    expect(await tracker.signal('SIGKILL')).toBe(0);
    expect(kill.mock.calls.map(([pid]) => pid)).toEqual([50]);
  });
});

describe('listProcesses', () => {
  it('lists this process and a child, with their groups and start times', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { detached: true, stdio: 'ignore' });
    try {
      const all = await listProcesses();
      expect(all.find((i) => i.pid === process.pid)).toMatchObject({ pid: process.pid, started: expect.stringMatching(/\d{4}$/) });
      expect(all.find((i) => i.pid === child.pid)).toMatchObject({ ppid: process.pid, pgid: child.pid });
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('ps on a busy Mac', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** A list that takes `ms`, counting how many run at once. */
  const slowList = (ms: number) => {
    const seen = { calls: 0, running: 0, most: 0 };
    const list = async () => {
      seen.calls++;
      seen.running++;
      seen.most = Math.max(seen.most, seen.running);
      await sleep(ms);
      seen.running--;
      return [p(100, 1, 100), p(200, 100, 200)];
    };
    return { list, seen };
  };

  it("the run's trackers scan with one ps at a time, the next only once the last has ended", async () => {
    // On the test's own clock: a busy Mac runs real timers late, and so fewer scans in real time.
    jest.useFakeTimers();
    try {
      const { list, seen } = slowList(300);
      const shared = sharedList(list);
      const trackers = [new ProcessTracker(100, shared.current, shared.fresh), new ProcessTracker(200, shared.current, shared.fresh)];
      const stop = trackEvery(trackers, 50);
      await jest.advanceTimersByTimeAsync(1_400);
      stop();
      await jest.advanceTimersByTimeAsync(400);
      expect(seen.most).toBe(1);
      // Each ps takes 300 ms and the next starts 50 ms after it: 4 in 1.4 s (at 50, 400, 750 and 1,100 ms), not 28.
      expect(seen.calls).toBe(4);
      await jest.advanceTimersByTimeAsync(400);
      expect(seen.calls).toBe(4);
      expect(trackers[0].found.map((i) => i.pid)).toEqual([200]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a signal waits for the ps under way and uses one begun after it was asked for; signals asked for together share it', async () => {
    const { list, seen } = slowList(200);
    const shared = sharedList(list);
    const scanning = shared.current();
    const both = Promise.all([shared.fresh(), shared.fresh()]);
    expect(await shared.current()).toBe(await scanning);
    await both;
    expect(seen).toMatchObject({ calls: 2, most: 1 });
  });

  it('the last scan uses a ps begun once it was asked for: a command started while the one under way ran is found', async () => {
    let table = [p(100, 1, 100)];
    // Each ps reads the table as it begins, and answers a moment later.
    const shared = sharedList(() => {
      const read = table;
      return new Promise<ProcessInfo[]>((resolve) => setTimeout(() => resolve(read), 50));
    });
    const tracker = new ProcessTracker(100, shared.current, shared.fresh);
    const underWay = tracker.scan();
    table = [p(100, 1, 100), p(300, 100, 300)];
    const last = tracker.scan(true);
    await Promise.all([underWay, tracker.scan()]);
    expect(tracker.found).toEqual([]);
    await last;
    expect(tracker.found.map((i) => i.pid)).toEqual([300]);
  });

  it('a ps that hangs is killed after the timeout, and counts as an empty list', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-ps-'));
    const execFile = jest.spyOn(childProcess, 'execFile');
    try {
      // It outlasts the test: it ends only if it's killed, however late a busy Mac gets to it.
      const ps = path.join(dir, 'ps');
      fs.writeFileSync(ps, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
      expect(await listProcesses(ps, 500)).toEqual([]);
      const hung = execFile.mock.results[0].value as ChildProcess;
      expect(hung.signalCode).toBe('SIGKILL');
      expect(alive(hung.pid!)).toBe(false);
    } finally {
      execFile.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
