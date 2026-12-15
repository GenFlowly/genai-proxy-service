import { execFile } from 'child_process';

export interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  /** When it started, as ps says it: tells a process from a later one that got the same id. */
  started: string;
}

/** Every process of this user, from ps. Empty when ps can't be run. */
export function listProcesses(): Promise<ProcessInfo[]> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-x', '-o', 'pid=,ppid=,pgid=,lstart='], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve([]);
      resolve(stdout.split('\n').flatMap((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
        return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), started: match[4] }] : [];
      }));
    });
  });
}

/**
 * Everything a CLI started, kept track of while it runs. OpenCode puts its server, its terminal
 * helper and each command in process groups of their own, so ending the CLI's group doesn't reach
 * them: these are found by walking the tree from the CLI, and remembered, so a command left running
 * in the background is still found once its parent is gone.
 */
export class ProcessTracker {
  private readonly seen = new Map<number, ProcessInfo>();

  constructor(private readonly rootPid: number, private readonly list: () => Promise<ProcessInfo[]> = listProcesses) {}

  /** Adds what runs under the CLI now. */
  async scan(): Promise<void> {
    const all = await this.list();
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
    const all = await this.list();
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
