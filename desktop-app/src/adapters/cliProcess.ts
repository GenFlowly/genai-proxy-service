import { ChildProcess, spawn } from 'child_process';
import readline from 'readline';

/** How long a stopped CLI gets to end itself before its whole process group is killed. */
export const STOP_GRACE_MS = 1_500;
const STDERR_KEPT = 4_000;

export interface CliExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface CliProcess {
  /** The CLI's process id, undefined if it never started. Its process group has the same id. */
  readonly pid: number | undefined;
  /** stdout, a line at a time. */
  lines: AsyncIterable<string>;
  /** The end of what it wrote to stderr, for a failure's details. */
  stderr(): string;
  exited: Promise<CliExit>;
  /** True once stop() was called. */
  readonly stopping: boolean;
  /** SIGTERM to the CLI's process group, then SIGKILL to what's left after the grace period. */
  stop(graceMs?: number): Promise<void>;
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is already gone.
  }
}

/** What a CLI needs from the system to find its tools, its home folder and its own sign-in. */
const SYSTEM_ENV = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG'];

/**
 * A CLI's environment: PATH, the system basics and the variables it reads itself, never the app's
 * own (no token, no key, nothing of ours).
 */
export function cliEnv(searchPath: string, passEnv: readonly string[], source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: searchPath };
  for (const name of [...SYSTEM_ENV, ...passEnv]) if (source[name] !== undefined) env[name] = source[name];
  return env;
}

/**
 * Starts a CLI in a process group of its own, so stopping it ends everything it started too. When
 * it ends by itself, anything it left running (a dev server, a watcher) is killed with the group.
 */
export function startCli(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): CliProcess {
  const child = spawn(file, args, { cwd: options.cwd, env: options.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-STDERR_KEPT);
  });
  let stopping = false;
  const exited = new Promise<CliExit>((resolve) => {
    child.on('error', (error) => {
      stderr += `\n${(error as NodeJS.ErrnoException).code ?? ''} ${error.message}`;
      resolve({ code: null, signal: null });
    });
    child.on('exit', (code, signal) => {
      killGroup(child, 'SIGKILL');
      resolve({ code, signal });
    });
  });
  return {
    pid: child.pid,
    lines: readline.createInterface({ input: child.stdout!, crlfDelay: Infinity }),
    stderr: () => stderr,
    exited,
    get stopping() {
      return stopping;
    },
    async stop(graceMs = STOP_GRACE_MS) {
      stopping = true;
      killGroup(child, 'SIGTERM');
      const timer = new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), graceMs).unref());
      if ((await Promise.race([exited, timer])) === 'late') killGroup(child, 'SIGKILL');
      await exited;
    },
  };
}
