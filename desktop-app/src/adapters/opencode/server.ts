import { ChildProcess, spawn } from 'child_process';
import net from 'net';
import readline from 'readline';

/** How long OpenCode's server gets to say it's ready. */
export const READY_TIMEOUT_MS = 30_000;
const STDERR_KEPT = 4_000;

/** A port on 127.0.0.1 nothing listens on now: the server's, which the run's sandbox lets it listen on. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

export interface OpenCodeServer {
  readonly pid: number | undefined;
  /** Where it listens: http://127.0.0.1:<port>. */
  readonly url: string;
  stderr(): string;
  exited: Promise<void>;
  /** Closes its input, which ends it; whatever is left after a moment is killed. */
  end(graceMs?: number): Promise<void>;
  /** Ends it now: SIGTERM to its process group, then SIGKILL. */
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

/**
 * Starts OpenCode's server (opencode serve --stdio --port <port>), in a process group of its own,
 * and waits for the line it prints once it listens: {"url": "http://127.0.0.1:<port>"}. With
 * --stdio it ends when its input closes, so it doesn't outlive the app. Fails when it ends first,
 * says nothing in time, or says it listens anywhere but where it was told to.
 */
export function startServer(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; port: number; timeoutMs?: number }): Promise<OpenCodeServer> {
  const child = spawn(file, args, { cwd: options.cwd, env: options.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  let ended = false;
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-STDERR_KEPT);
  });
  child.stdin!.on('error', () => undefined);
  const exited = new Promise<void>((resolve) => {
    child.on('error', (error) => {
      stderr += `\n${error.message}`;
      resolve();
    });
    child.on('exit', () => {
      // Its commands are in groups of their own (the run's trackers end those); its own group goes with it.
      killGroup(child, 'SIGKILL');
      ended = true;
      resolve();
    });
  });
  const expected = `http://127.0.0.1:${options.port}`;
  const stop = async (graceMs = 1_500) => {
    if (ended) return;
    killGroup(child, 'SIGTERM');
    const late = await Promise.race([exited.then(() => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), graceMs).unref())]);
    if (late) killGroup(child, 'SIGKILL');
    await exited;
  };
  const server: OpenCodeServer = {
    pid: child.pid,
    url: expected,
    stderr: () => stderr,
    exited,
    stop,
    async end(graceMs = 2_000) {
      child.stdin!.end();
      const late = await Promise.race([exited.then(() => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), graceMs).unref())]);
      if (late) await stop(0);
    },
  };
  return new Promise((resolve, reject) => {
    const lines = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    let settled = false;
    const fail = (why: string) => {
      if (settled) return;
      settled = true;
      lines.close();
      void stop(0).then(() => reject(new Error(`${why}${stderr.trim() ? `: ${stderr.trim().split('\n').slice(-3).join(' | ')}` : ''}`)));
    };
    const timer = setTimeout(() => fail(`OpenCode's server didn't start within ${Math.round((options.timeoutMs ?? READY_TIMEOUT_MS) / 1000)} s`), options.timeoutMs ?? READY_TIMEOUT_MS);
    timer.unref();
    lines.once('line', (line) => {
      clearTimeout(timer);
      let url: unknown;
      try {
        url = (JSON.parse(line) as { url?: unknown }).url;
      } catch {
        // Not the line it should print.
      }
      if (url !== expected) return fail(`OpenCode's server didn't say it listens at ${expected}`);
      settled = true;
      // Whatever else it prints isn't ours to read; it's drained so it never blocks.
      child.stdout!.resume();
      resolve(server);
    });
    void exited.then(() => {
      clearTimeout(timer);
      fail("OpenCode's server ended before it was ready");
    });
  });
}
