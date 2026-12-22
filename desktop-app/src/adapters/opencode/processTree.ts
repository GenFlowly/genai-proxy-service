import { execFile } from 'child_process';

export interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  /** When it started, as ps says it: tells a process from a later one that got the same id. */
  started: string;
}

/** How long one ps may take before it's killed and the list counts as empty. */
export const PS_TIMEOUT_MS = 5_000;

/**
 * Every process of this user, from ps. Empty when ps can't be run or takes longer than the
 * timeout: it's then killed outright, so a ps stuck on a busy Mac doesn't linger.
 */
export function listProcesses(ps = '/bin/ps', timeoutMs = PS_TIMEOUT_MS): Promise<ProcessInfo[]> {
  return new Promise((resolve) => {
    execFile(ps, ['-x', '-o', 'pid=,ppid=,pgid=,lstart='], { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve([]);
      resolve(stdout.split('\n').flatMap((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
        return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), started: match[4] }] : [];
      }));
    });
  });
}

type List = () => Promise<ProcessInfo[]>;

/**
 * The process list for a run's trackers, one ps at a time. `current` answers with the ps under
 * way, or starts one: scans asked for together share it. `fresh` is a list begun after it was
 * asked for, for signalling, so nothing started in the meantime is missed: it waits for the ps
 * under way to end first, and freshes asked for together share one ps too.
 */
export function sharedList(list: List = listProcesses): { current: List; fresh: List } {
  let running: Promise<ProcessInfo[]> | undefined;
  let waiting: Promise<ProcessInfo[]> | undefined;
  const current = () => {
    running ??= list().finally(() => {
      running = undefined;
    });
    return running;
  };
  const fresh = () => {
    waiting ??= (running ?? Promise.resolve([])).catch(() => []).then(() => {
      waiting = undefined;
      return current();
    });
    return waiting;
  };
  return { current, fresh };
}

/**
 * Scans the trackers now and again while a run goes on: each scan starts once the one before has
 * ended and `everyMs` has passed, so on a busy Mac they never pile up. Returns a stop function.
 */
export function trackEvery(trackers: ProcessTracker[], everyMs: number): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const tick = () => {
    void Promise.all(trackers.map((tracker) => tracker.scan())).catch(() => undefined).finally(() => {
      if (!stopped) {
        timer = setTimeout(tick, everyMs);
        timer.unref();
      }
    });
  };
  timer = setTimeout(tick, everyMs);
  timer.unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/**
 * Everything a CLI started, kept track of while it runs. OpenCode puts its server, its terminal
 * helper and each command in process groups of their own, so ending the CLI's group doesn't reach
 * them: these are found by walking the tree from the CLI, and remembered, so a command left running
 * in the background is still found once its parent is gone.
 */
export class ProcessTracker {
  private readonly seen = new Map<number, ProcessInfo>();

  /** `list` for scanning; `freshList` for the last scan and for signalling, a list begun once it's asked for. */
  constructor(private readonly rootPid: number, private readonly list: List = listProcesses, private readonly freshList: List = list) {}

  /**
   * Adds what runs under the CLI now. The last scan before the CLI and its server end is `fresh`:
   * the ps under way may have begun before their latest command started, and once they've ended,
   * a command in a process group of its own can't be traced to them.
   */
  async scan(fresh = false): Promise<void> {
    const all = await (fresh ? this.freshList() : this.list());
    const children = new Map<number, ProcessInfo[]>();
    for (const info of all) children.set(info.ppid, [...(children.get(info.ppid) ?? []), info]);
    const queue = [this.rootPid, ...this.seen.keys()];
    const visited = new Set<number>();
    while (queue.length) {
      const pid = queue.shift()!;
      if (visited.has(pid)) continue;
      visited.add(pid);
      for (const child of children.get(pid) ?? []) {
        const known = this.seen.get(child.pid);
        if (known && known.started !== child.started) continue;
        this.seen.set(child.pid, child);
        queue.push(child.pid);
      }
    }
  }

  /** The processes it found, for tests. */
  get found(): ProcessInfo[] {
    return [...this.seen.values()];
  }

  /**
   * Sends a signal to whatever is still running of what it found, and of the process groups they
   * lead. A process counts only if it's the same one (same start), so an id reused since is left
   * alone. A group's id can't be reused while anything is left in it, so a process in one of those
   * groups is the run's even when the group's leader has ended.
   */
  async signal(signal: NodeJS.Signals): Promise<number> {
    const all = await this.freshList();
    const now = new Map(all.map((info) => [info.pid, info]));
    const groups = new Set([...this.seen.values()].filter((info) => info.pgid === info.pid).map((info) => info.pid));
    let sent = 0;
    for (const info of all) {
      const known = this.seen.get(info.pid);
      const same = known !== undefined && known.started === info.started;
      const leader = now.get(info.pgid);
      const inGroup = groups.has(info.pgid) && (leader === undefined || leader.started === this.seen.get(info.pgid)?.started);
      if (!same && !inGroup) continue;
      if (info.pid <= 1 || info.pid === process.pid) continue;
      try {
        process.kill(info.pid, signal);
        sent++;
      } catch {
        // It ended already.
      }
    }
    return sent;
  }
}
