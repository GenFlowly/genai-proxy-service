import { spawn } from 'child_process';
import type { StatusOutcome } from './types';

/** How long an agent's status command gets: Claude Code checks its servers at once, and gives one that doesn't answer 30 s. */
export const STATUS_LIMIT_MS = 45_000;
/** The most output a status command may print before it is stopped: a list is a few kilobytes. */
export const MAX_STATUS_OUTPUT = 1024 * 1024;
/** How long output may still arrive after the command exited. */
const EXIT_DRAIN_MS = 200;

/** How long what is left of the group gets after SIGTERM: a `docker run` client stops its container then. */
export const STOP_GRACE_MS = 3_000;

/**
 * Runs an agent's status command outside any run, in a process group of its own. At the limit, or
 * once it ends, the whole group gets SIGTERM and, after a grace period, SIGKILL, so no server it
 * started for its checks is left running (a SIGKILL alone would leave a container its `docker run`
 * started). Its output is only ever parsed: never logged, never kept.
 */
export function runStatusCommand(file: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; limitMs?: number; maxOutput?: number; graceMs?: number }): Promise<StatusOutcome> {
  const limitMs = options.limitMs ?? STATUS_LIMIT_MS;
  const graceMs = options.graceMs ?? STOP_GRACE_MS;
  const maxOutput = options.maxOutput ?? MAX_STATUS_OUTPUT;
  return new Promise((resolve) => {
    let output = '';
    let done = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, [...args], { cwd: options.cwd, env: options.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve({ ok: false, reason: 'failed' });
      return;
    }
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // Nothing of it is left.
      }
    };
    let stopping = false;
    const stopGroup = () => {
      if (stopping) return;
      stopping = true;
      signalGroup('SIGTERM');
      setTimeout(() => signalGroup('SIGKILL'), graceMs).unref();
    };
    const finish = (outcome: StatusOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stopGroup();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'timed_out' }), limitMs);
    const take = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > maxOutput) finish({ ok: false, reason: 'failed' });
    };
    child.stdout!.on('data', take);
    child.stderr!.on('data', take);
    child.on('error', () => finish({ ok: false, reason: 'failed' }));
    // A server the command started may hold its output open after it exits: the group goes, and what was printed counts.
    child.on('exit', (code) => {
      stopGroup();
      setTimeout(() => finish({ ok: true, output, code }), EXIT_DRAIN_MS);
    });
    child.on('close', (code) => finish({ ok: true, output, code }));
  });
}
