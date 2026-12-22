import childProcess, { ChildProcess } from 'child_process';
import fs from 'fs';

/** How long a killed process may stay in the table: until the system reaps it, a moment, or seconds on a busy Mac. */
const REAP_MS = 10_000;

/** Whether a process is in the table. A killed one is until the system reaps it. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether a process has left the table within `ms`. */
export async function gone(pid: number, ms = REAP_MS): Promise<boolean> {
  const end = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

/** The pid in a file a process writes, once it's there: the file exists a moment before the pid is in it. */
export async function pidWritten(file: string): Promise<number> {
  const read = () => (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0);
  while (!(read() > 0)) await new Promise((resolve) => setTimeout(resolve, 100));
  return read();
}

/**
 * Records the ps runs made from now on, until `restore`. OpenCode looks its processes up with
 * /bin/ps, and on a busy Mac one takes seconds: the system's time, not the code's, so a budget for
 * the code leaves it out. `during` is how much of a stretch of time a ps was running.
 */
export function recordPsRuns(): { during(from: number, to: number): number; restore(): void } {
  const execFile = childProcess.execFile as (...args: unknown[]) => ChildProcess;
  const runs: { began: number; ended?: number }[] = [];
  const spy = jest.spyOn(childProcess, 'execFile').mockImplementation(((...args: unknown[]) => {
    const child = execFile(...args);
    if (args[0] === '/bin/ps') {
      const run: { began: number; ended?: number } = { began: Date.now() };
      runs.push(run);
      child.once('close', () => {
        run.ended = Date.now();
      });
    }
    return child;
  }) as typeof childProcess.execFile);
  return {
    during: (from, to) => runs.reduce((sum, run) => sum + Math.max(0, Math.min(run.ended ?? to, to) - Math.max(run.began, from)), 0),
    restore: () => spy.mockRestore(),
  };
}
